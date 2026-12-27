package com.ai.assistance.shower;

import android.app.ActivityOptions;
import android.content.ComponentName;
import android.content.Intent;
import android.os.Binder;
import android.os.Bundle;

import com.ai.assistance.shower.wrappers.ServiceManager;

import java.util.function.BooleanSupplier;
import java.util.function.Predicate;

/** A single-display capability. Main also checks the actual DisplaySession identity on every launch. */
final class ShowerHome {
    private ShowerHome() { }

    static boolean show(String targetPackage, int allowedUid, int displayId, BooleanSupplier active, Predicate<String> launch) {
        long identity = Binder.clearCallingIdentity();
        try {
            IShowerHome.Stub home = new IShowerHome.Stub() {
                private void enforceCaller() {
                    if (Binder.getCallingUid() != allowedUid) throw new SecurityException("Invalid viewer");
                }

                @Override public boolean isActiveForDisplay(int requestedId) {
                    enforceCaller();
                    return requestedId == displayId && displayId > 0 && active.getAsBoolean();
                }

                @Override public boolean launchPackage(String pkg) {
                    enforceCaller();
                    if (pkg == null || targetPackage.equals(pkg)) return false;
                    long caller = Binder.clearCallingIdentity();
                    try {
                        return launch.test(pkg);
                    } finally {
                        Binder.restoreCallingIdentity(caller);
                    }
                }
            };
            Intent intent = new Intent("com.example.launcherprobe.action.SHOWER_HOME");
            intent.setComponent(new ComponentName(targetPackage, "com.example.launcherprobe.ShowerHomeActivity"));
            // One document task per virtual display; middle click returns to it.
            intent.setData(android.net.Uri.parse("pibot-shower://display/" + displayId));
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_NEW_DOCUMENT
                    | Intent.FLAG_ACTIVITY_EXCLUDE_FROM_RECENTS | Intent.FLAG_ACTIVITY_NO_ANIMATION);
            intent.putExtra("shower_display_id", displayId);
            Bundle capability = new Bundle();
            capability.putBinder("shower_home_capability", home);
            intent.putExtra("shower_home_capability_bundle", capability);
            ActivityOptions options = ActivityOptions.makeBasic();
            options.setLaunchDisplayId(displayId);
            if (ServiceManager.getActivityManager().startActivity(intent, options.toBundle()) >= 0) return true;
            Main.logToFile("Shower app picker rejected on display " + displayId, null);
            return false;
        } catch (RuntimeException unavailable) {
            // OEMs may refuse starting an Activity here. Explicit Bot launches must remain possible.
            Main.logToFile("Shower app picker unavailable on display " + displayId, unavailable);
            return false;
        } finally {
            Binder.restoreCallingIdentity(identity);
        }
    }
}
