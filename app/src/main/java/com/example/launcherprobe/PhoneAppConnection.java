package com.example.launcherprobe;

import android.content.ComponentName;
import android.content.Context;
import android.content.ServiceConnection;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Process;

import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;

import rikka.shizuku.Shizuku;

/** Only bind the dedicated, non-daemon UserService while querying apps or running a tool. */
class PhoneAppConnection {
    private final Context context;
    private final Handler main = new Handler(Looper.getMainLooper());
    private Binding binding;
    private final Runnable idle = this::releaseIdle;
    private int users;

    PhoneAppConnection(Context context) {
        this.context = context;
    }

    String state() {
        if (Build.VERSION.SDK_INT < 36 || Process.myUid() > Process.LAST_APPLICATION_UID) return "unsupported";
        try {
            if (!Shizuku.pingBinder()) return "stopped";
            if (Shizuku.checkSelfPermission() != PackageManager.PERMISSION_GRANTED) return "permission";
            return Shizuku.getUid() == Process.SHELL_UID ? "available" : "unsupported";
        } catch (RuntimeException unavailable) {
            return "unavailable";
        }
    }

    private final class Binding implements ServiceConnection {
        final CompletableFuture<IPhoneApps> ready = new CompletableFuture<>();
        final Shizuku.UserServiceArgs args = new Shizuku.UserServiceArgs(
                new ComponentName(context, PhoneAppService.class))
                .tag("phone-apps").processNameSuffix("phone_apps").daemon(false).version(1);

        void start() {
            try {
                Shizuku.bindUserService(args, this);
            } catch (RuntimeException failure) {
                ready.completeExceptionally(failure);
            }
        }

        @Override public void onServiceConnected(ComponentName name, IBinder binder) {
            if (binder == null) onServiceDisconnected(name);
            else ready.complete(IPhoneApps.Stub.asInterface(binder));
        }

        @Override public void onServiceDisconnected(ComponentName name) {
            ready.completeExceptionally(new IllegalStateException());
            synchronized (PhoneAppConnection.this) {
                if (binding == this) binding = null;
            }
        }
    }

    interface Call<T> {
        T run(IPhoneApps service) throws Exception;
    }

    <T> T call(Call<T> action) throws Exception {
        Binding current;
        synchronized (this) {
            main.removeCallbacks(idle);
            if (binding == null) {
                binding = new Binding();
                main.post(binding::start);
            }
            current = binding;
            users++;
        }
        try {
            IPhoneApps service = current.ready.get(5, TimeUnit.SECONDS);
            if (!service.asBinder().isBinderAlive()) throw new android.os.DeadObjectException();
            return action.run(service);
        } catch (android.os.DeadObjectException dead) {
            current.onServiceDisconnected(null);
            throw dead;
        } finally {
            synchronized (this) {
                if (--users == 0) main.postDelayed(idle,
                        current.ready.isCompletedExceptionally() || !current.ready.isDone() ? 0 : 30_000);
            }
        }
    }

    private void releaseIdle() {
        Binding previous;
        synchronized (this) {
            if (users != 0 || binding == null) return;
            previous = binding;
            binding = null;
        }
        try {
            Shizuku.unbindUserService(previous.args, previous, true);
        } catch (RuntimeException ignored) {
            // Shizuku may have stopped first.
        }
    }
}
