package com.example.launcherprobe;

import static android.Manifest.permission.ACCESS_BACKGROUND_LOCATION;
import static android.Manifest.permission.ACCESS_COARSE_LOCATION;
import static android.Manifest.permission.ACCESS_FINE_LOCATION;
import static android.location.LocationManager.NETWORK_PROVIDER;
import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.robolectric.Shadows.shadowOf;

import android.app.Activity;
import android.app.Application;
import android.location.Location;
import android.location.LocationManager;
import android.location.LocationRequest;
import android.os.SystemClock;

import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.Robolectric;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;
import org.robolectric.shadows.ShadowLocationManager;
import org.robolectric.shadows.ShadowSystemClock;

import java.time.Duration;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34, manifest = Config.NONE)
public class PhoneLocationTest {
    private Application app;
    private ShadowLocationManager manager;
    private PhoneLocation location;

    @Before public void setup() {
        app = RuntimeEnvironment.getApplication();
        shadowOf(app).denyPermissions(ACCESS_BACKGROUND_LOCATION, ACCESS_FINE_LOCATION, ACCESS_COARSE_LOCATION);
        manager = shadowOf(app.getSystemService(LocationManager.class));
        manager.setLocationEnabled(true);
        manager.setProviderEnabled(LocationManager.FUSED_PROVIDER, false);
        manager.setProviderEnabled(LocationManager.GPS_PROVIDER, false);
        manager.setProviderEnabled(NETWORK_PROVIDER, true);
        location = new PhoneLocation(app);
    }

    @Test public void permissionRequestOffersBothChoicesButNeverBackgroundOrAnUpgrade() throws Exception {
        Activity first = Robolectric.buildActivity(Activity.class).setup().get();
        BotOnboarding.performAction(first, "location-permission");
        assertArrayEquals(new String[]{ACCESS_COARSE_LOCATION, ACCESS_FINE_LOCATION},
                shadowOf(first).getLastRequestedPermission().requestedPermissions);
        shadowOf(app).grantPermissions(ACCESS_COARSE_LOCATION);
        Activity second = Robolectric.buildActivity(Activity.class).setup().get();
        BotOnboarding.performAction(second, "location-permission");
        assertNull(shadowOf(second).getLastRequestedPermission());
        JSONObject status = BotOnboarding.status(app);
        assertEquals("coarse", status.getString("locationPermission"));
        assertTrue(status.getBoolean("locationEnabled"));
        assertFalse(status.getBoolean("locationBackgroundGranted"));
        shadowOf(app).grantPermissions(ACCESS_FINE_LOCATION, ACCESS_BACKGROUND_LOCATION);
        assertEquals("fine", BotOnboarding.status(app).getString("locationPermission"));
        assertTrue(BotOnboarding.status(app).getBoolean("locationBackgroundGranted"));
    }

    @Test public void rejectsMissingPermissionDisabledServiceAndUnavailableProviders() throws Exception {
        assertFalse(location.ready());
        assertEquals("PHONE_LOCATION_PERMISSION", location.current(() -> true).getString("code"));
        shadowOf(app).grantPermissions(ACCESS_COARSE_LOCATION);
        manager.setLocationEnabled(false);
        assertFalse(location.ready());
        assertEquals("PHONE_LOCATION_OFF", location.current(() -> true).getString("code"));
        manager.setLocationEnabled(true);
        manager.setProviderEnabled(NETWORK_PROVIDER, false);
        assertEquals("PHONE_LOCATION_UNAVAILABLE", location.current(() -> true).getString("code"));
    }

    private Location sample() {
        Location fix = new Location(NETWORK_PROVIDER);
        fix.setElapsedRealtimeNanos(SystemClock.elapsedRealtimeNanos());
        fix.setTime(1_750_000_000_000L);
        fix.setLatitude(12.345);
        fix.setLongitude(-23.456);
        fix.setAccuracy(1500);
        fix.setMock(true);
        return fix;
    }

    // Run the synthetic event on the native call's next cancellation check, after subscription.
    private JSONObject duringRequest(Runnable event) {
        JSONObject reply = location.current(() -> {
            if (!manager.getLocationRequests(NETWORK_PROVIDER).isEmpty()) {
                LocationRequest request = manager.getLocationRequests(NETWORK_PROVIDER).get(0);
                assertEquals(1, request.getMaxUpdates());
                assertEquals(14_000L, request.getDurationMillis());
                event.run();
            }
            return true;
        });
        assertTrue(manager.getLocationRequests(NETWORK_PROVIDER).isEmpty());
        return reply;
    }

    @Test(timeout = 5000) public void onlyFreshFixReturnsCoordinatesAndOriginalMetadata() throws Exception {
        shadowOf(app).grantPermissions(ACCESS_COARSE_LOCATION);
        assertTrue(location.ready());
        Location cached = sample();
        ShadowSystemClock.advanceBy(Duration.ofSeconds(1));
        assertEquals("PHONE_LOCATION_UNAVAILABLE", duringRequest(() -> manager.simulateLocation(cached)).getString("code"));
        JSONObject result = duringRequest(() -> manager.simulateLocation(sample())).getJSONObject("data");
        assertEquals("coarse", result.getString("permission"));
        assertEquals("WGS84", result.getString("coordinateSystem"));
        assertEquals(NETWORK_PROVIDER, result.getString("provider"));
        assertEquals(12.345, result.getDouble("latitude"), 0);
        assertEquals(-23.456, result.getDouble("longitude"), 0);
        assertEquals(1500, result.getInt("accuracyMeters"));
        assertEquals(1_750_000_000_000L, result.getLong("timestamp"));
        assertEquals(0, result.getLong("ageMs"));
        assertTrue(result.getBoolean("mock"));
    }

    @Test(timeout = 5000) public void cancelledTimedOutAndDowngradedRequestsNeverDiscloseAFix() throws Exception {
        shadowOf(app).grantPermissions(ACCESS_COARSE_LOCATION, ACCESS_FINE_LOCATION);
        assertEquals("PHONE_LOCATION_CANCELLED", location.current(() -> manager.getLocationRequests(NETWORK_PROVIDER).isEmpty()).getString("code"));
        assertTrue(manager.getLocationRequests(NETWORK_PROVIDER).isEmpty());
        assertEquals("PHONE_LOCATION_TIMEOUT", duringRequest(() -> ShadowSystemClock.advanceBy(Duration.ofSeconds(15))).getString("code"));
        assertEquals("PHONE_LOCATION_PERMISSION", duringRequest(() -> {
            manager.simulateLocation(sample());
            shadowOf(app).denyPermissions(ACCESS_FINE_LOCATION);
        }).getString("code"));
    }
}
