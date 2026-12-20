package com.example.launcherprobe;

import static com.example.launcherprobe.BotHostUiProtocol.object;
import static com.example.launcherprobe.PhoneApps.error;
import static com.example.launcherprobe.PhoneApps.success;

import android.Manifest;
import android.annotation.SuppressLint;
import android.content.Context;
import android.content.pm.PackageManager;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.location.LocationRequest;
import android.os.SystemClock;

import org.json.JSONObject;

import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;

/** Android-only, one fresh fix per Center call. No stored positions or long-lived service. */
class PhoneLocation {
    private static final long TIMEOUT_MS = 14_000;
    private static final String[] PROVIDERS = {LocationManager.FUSED_PROVIDER,
            LocationManager.NETWORK_PROVIDER, LocationManager.GPS_PROVIDER};
    private final Context context;

    PhoneLocation(Context context) {
        this.context = context;
    }

    static String permission(Context context) {
        try {
            if (context.checkSelfPermission(Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED) return "fine";
            if (context.checkSelfPermission(Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED) return "coarse";
            return "none";
        } catch (RuntimeException unavailable) {
            return "none";
        }
    }

    static boolean enabled(Context context) {
        try {
            LocationManager manager = context.getSystemService(LocationManager.class);
            return manager != null && manager.isLocationEnabled();
        } catch (RuntimeException unavailable) {
            return false;
        }
    }

    boolean ready() {
        return !"none".equals(permission(context)) && enabled(context);
    }

    // getCurrentLocation can deliver a cached sample. Bound each provider to one new update instead.
    @SuppressLint("MissingPermission") // Checked before registration and again before disclosing the result.
    JSONObject current(BooleanSupplier active) {
        if (!active.getAsBoolean()) return error("PHONE_LOCATION_CANCELLED");
        String grant = permission(context);
        if ("none".equals(grant)) return error("PHONE_LOCATION_PERMISSION");
        LocationManager manager = context.getSystemService(LocationManager.class);
        if (manager == null) return error("PHONE_LOCATION_UNAVAILABLE");
        long start = SystemClock.elapsedRealtimeNanos();
        long deadline = start + TimeUnit.MILLISECONDS.toNanos(TIMEOUT_MS);
        LinkedBlockingQueue<Location> fixes = new LinkedBlockingQueue<>();
        LocationListener listener = fixes::offer;
        int pending = 0;
        try {
            if (!manager.isLocationEnabled()) return error("PHONE_LOCATION_OFF");
            LocationRequest request = new LocationRequest.Builder(0).setMaxUpdates(1).setDurationMillis(TIMEOUT_MS)
                    .setQuality("fine".equals(grant) ? LocationRequest.QUALITY_HIGH_ACCURACY
                            : LocationRequest.QUALITY_BALANCED_POWER_ACCURACY).build();
            for (String provider : PROVIDERS) {
                if (!manager.isProviderEnabled(provider)) continue;
                if (!active.getAsBoolean()) return error("PHONE_LOCATION_CANCELLED");
                try {
                    manager.requestLocationUpdates(provider, request, Runnable::run, listener);
                    pending++;
                } catch (IllegalArgumentException absent) {
                    // Some devices do not expose all three providers.
                }
            }
            while (pending > 0) {
                Location fix = fixes.poll(Math.min(deadline - SystemClock.elapsedRealtimeNanos(),
                        TimeUnit.MILLISECONDS.toNanos(200)), TimeUnit.NANOSECONDS);
                if (!active.getAsBoolean()) return error("PHONE_LOCATION_CANCELLED");
                if (!grant.equals(permission(context))) return error("PHONE_LOCATION_PERMISSION");
                if (!manager.isLocationEnabled()) return error("PHONE_LOCATION_OFF");
                long now = SystemClock.elapsedRealtimeNanos();
                if (now >= deadline) return error("PHONE_LOCATION_TIMEOUT");
                if (fix == null) continue;
                pending--;
                if (!valid(fix, start, now)) continue;
                return success(object("latitude", fix.getLatitude(), "longitude", fix.getLongitude(),
                        "coordinateSystem", "WGS84", "accuracyMeters", fix.getAccuracy(),
                        "timestamp", fix.getTime(), "ageMs", TimeUnit.NANOSECONDS.toMillis(now - fix.getElapsedRealtimeNanos()),
                        "provider", fix.getProvider(), "permission", grant, "mock", fix.isMock()));
            }
            return error("PHONE_LOCATION_UNAVAILABLE");
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return error("PHONE_LOCATION_CANCELLED");
        } catch (SecurityException denied) {
            return error("PHONE_LOCATION_PERMISSION");
        } catch (RuntimeException unavailable) {
            return error("PHONE_LOCATION_UNAVAILABLE");
        } finally {
            try {
                manager.removeUpdates(listener);
            } catch (RuntimeException unavailable) {
                // The system also enforces maxUpdates and duration if permission was revoked.
            }
        }
    }

    private static boolean valid(Location fix, long start, long now) {
        return fix.getElapsedRealtimeNanos() >= start && fix.getElapsedRealtimeNanos() <= now
                && fix.getTime() > 0 && fix.getProvider() != null && !fix.getProvider().isBlank()
                && fix.hasAccuracy() && Float.isFinite(fix.getAccuracy()) && fix.getAccuracy() > 0
                && Math.abs(fix.getLatitude()) <= 90 && Math.abs(fix.getLongitude()) <= 180;
    }
}
