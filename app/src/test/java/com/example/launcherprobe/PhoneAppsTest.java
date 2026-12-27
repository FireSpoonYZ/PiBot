package com.example.launcherprobe;

import static com.example.launcherprobe.BotHostUiProtocol.object;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.content.SharedPreferences;
import android.os.RemoteException;
import android.os.SystemClock;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

import java.util.concurrent.TimeUnit;
import java.util.function.BooleanSupplier;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34, manifest = Config.NONE)
public class PhoneAppsTest {
    private SharedPreferences grants;
    private SharedPreferences writes;
    private PhoneAppConnection connection;
    private PhoneApps apps;
    private PhoneLocation location;
    private boolean locationReady;
    private int fixes;
    private Runnable beforeFix = () -> {};
    private boolean paired = true;
    private boolean loseReply;
    private int executions;
    private long serviceDeadline;
    private String state = "available";

    @Before public void setUp() {
        Context context = RuntimeEnvironment.getApplication();
        grants = context.getSharedPreferences("grants", Context.MODE_PRIVATE);
        writes = context.getSharedPreferences("writes", Context.MODE_PRIVATE);
        location = new PhoneLocation(context) {
            @Override boolean ready() { return locationReady; }
            @Override JSONObject current(BooleanSupplier active) {
                fixes++;
                beforeFix.run();
                if (!active.getAsBoolean()) return PhoneApps.error("PHONE_LOCATION_CANCELLED");
                if (!ready()) return PhoneApps.error("PHONE_LOCATION_PERMISSION");
                return PhoneApps.success(object("coordinateSystem", "WGS84"));
            }
        };
        IPhoneApps service = new IPhoneApps.Stub() {
            @Override public String availableTools() {
                return "[\"phone_notes_search\",\"phone_notes_create\",\"phone_calendar_delete\"]";
            }
            @Override public String execute(String name, String args, long deadline) throws RemoteException {
                executions++;
                serviceDeadline = deadline;
                if (loseReply) throw new RemoteException();
                if (name.startsWith("phone_express_")) return PhoneApps.success(object("success", true)).toString();
                return PhoneApps.success(object("noteId", "abc")).toString();
            }
            @Override public void destroy() {}
        };
        connection = new PhoneAppConnection(context) {
            @Override String state() { return state; }
            @Override <T> T call(Call<T> action) throws Exception { return action.run(service); }
        };
        apps = new PhoneApps(grants, writes, connection, () -> paired, location);
    }

    private JSONObject settings(JSONObject input) throws Exception {
        return apps.settings(input, paired, true).get(3, TimeUnit.SECONDS);
    }

    private JSONObject change(String group, boolean enabled) throws Exception {
        return object("group", group, "enabled", enabled, "binding", settings(object()).getString("binding"));
    }

    private JSONObject call(String name, JSONObject args) {
        JSONObject request = object("name", name, "args", args);
        if (!"phone_apps_list".equals(name) && !"phone_location_current".equals(name) && PhoneApp.find(name).write) {
            request = object("name", name, "args", args, "writeKey", "a".repeat(64),
                    "expiresAt", System.currentTimeMillis() + 20_000);
        }
        return apps.execute(request, () -> true);
    }

    @Test public void onlySharedGroupsAreDiscoverableAndRevocationWorksWithoutShizuku() throws Exception {
        assertTrue(BotHostUiProtocol.isOperation("phoneAppSettings"));
        assertFalse(BotHostUiProtocol.isOperation("phone_apps"));
        assertEquals("disabled", call("phone_apps_list", object()).getJSONObject("data").getString("state"));
        JSONObject grant = change("notesRead", true);
        settings(grant);
        assertEquals("[\"phone_notes_search\"]", call("phone_apps_list", object()).getJSONObject("data").getJSONArray("tools").toString());
        assertEquals("PHONE_APPS_DISABLED", call("phone_notes_create", object()).getString("code"));
        assertEquals("PHONE_APPS_DISABLED", call("phone_calendar_delete", object("eventId", "1")).getString("code"));
        paired = false;
        assertEquals("PHONE_APPS_DISABLED", call("phone_notes_search", object()).getString("code"));
        assertThrows(IllegalStateException.class, () -> settings(grant));
        state = "stopped";
        assertEquals(0, settings(change("notesRead", false)).getJSONArray("enabled").length());
        assertEquals(0, executions);
    }

    @Test public void sameCenterIsNotEnoughAfterAPartialRePair() {
        String url = "https://center.example.test";
        var binding = ClipboardSyncStorage.Binding.create(url, "phone", "current", null);
        var client = new BotHostClient.ClipboardCredentials(1, url, "phone", "current", null, binding, true, false, null);
        assertTrue(client.matchesHost(url + "/", "phone", "current", ""));
        assertFalse(client.matchesHost(url, "phone", "previous", ""));
        assertFalse(client.matchesHost(url, "other", "current", ""));
        assertFalse(client.matchesHost(url, "phone", "current", "new-ca"));
        assertFalse(client.matchesHost("https://other.example.test", "phone", "current", ""));
        var pending = new BotHostClient.ClipboardCredentials(2, url, "phone", "current", null, binding, false, true, null);
        assertFalse(pending.matchesHost(url, "phone", "current", ""));
    }

    @Test public void bindingChangeClearsGrantsAndRejectsLateUiAndNonCenterContexts() throws Exception {
        JSONObject old = change("notesCreate", true);
        settings(old);
        SharedPreferences.Editor edit = grants.edit();
        apps.resetBinding(edit);
        assertTrue(edit.commit());
        assertThrows(IllegalArgumentException.class, () -> settings(old));
        assertEquals(0, settings(object()).getJSONArray("enabled").length());
        assertThrows(IllegalArgumentException.class, () -> settings(change("arbitrary", true)));
        assertThrows(IllegalArgumentException.class, () -> PhoneApp.find("manageExpress"));
        JSONObject actor = object("kind", "center", "deviceId", "phone");
        JSONObject frame = object("context", actor, "arguments", object("name", "phone_apps_list", "args", object()));
        assertTrue(PhoneApps.validFrame(frame));
        actor.put("botId", "pretend-local");
        assertFalse(PhoneApps.validFrame(frame));
    }

    @Test public void duplicateWritesReturnOnlyMinimalReceiptsEvenAfterRestart() throws Exception {
        settings(change("notesCreate", true));
        JSONObject args = object("title", "test-title", "content", "synthetic note body");
        assertEquals("abc", call("phone_notes_create", args).getJSONObject("data").getString("noteId"));
        apps = new PhoneApps(grants, writes, connection, () -> paired, location);
        JSONObject reordered = object("content", "synthetic note body", "title", "test-title");
        assertEquals("abc", call("phone_notes_create", reordered).getJSONObject("data").getString("noteId"));
        assertEquals("REQUEST_CONFLICT", call("phone_notes_create", args.put("title", "different")).getString("code"));
        assertFalse(writes.getAll().toString().contains("synthetic note body"));
        assertFalse(writes.getAll().toString().contains("test-title"));
        settings(change("notesCreate", false));
        assertEquals("PHONE_APPS_DISABLED", call("phone_notes_create", reordered).getString("code"));
        assertEquals(1, executions);
    }

    @Test public void thawedWritesDoNotRestartTheCenterDeadlineOrConsumeTheRequestId() throws Exception {
        settings(change("notesCreate", true));
        JSONObject args = object("title", "test", "content", "synthetic");
        JSONObject request = object("name", "phone_notes_create", "args", args, "writeKey", "a".repeat(64));
        assertEquals("PHONE_APPS_UNAVAILABLE", apps.execute(request, () -> true).getString("code"));
        request.put("expiresAt", System.currentTimeMillis() - 1);
        assertEquals("PHONE_APPS_UNAVAILABLE", apps.execute(request, () -> true).getString("code"));
        assertTrue(writes.getAll().isEmpty());
        assertEquals(0, executions);

        request.put("expiresAt", System.currentTimeMillis() + 4000);
        assertTrue(apps.execute(request, () -> true).getBoolean("ok"));
        assertTrue(serviceDeadline <= SystemClock.elapsedRealtime() + 4000);
        assertTrue(call("phone_notes_create", args).getBoolean("ok"));
        assertEquals(1, executions);
    }

    @Test public void lostReceiptNeverReplaysAndInvalidTimesNeverReachBinder() throws Exception {
        settings(change("calendarWrite", true));
        JSONObject args = object("startTime", "2026-12-20T14:00:00+08:00", "endTime", "2026-12-20T05:30:00Z", "title", "event");
        assertEquals("INVALID_ARGUMENT", call("phone_calendar_create", args).getString("code"));
        args.put("endTime", "2026-12-20T07:00:00Z");
        loseReply = true;
        assertEquals("PHONE_WRITE_UNCONFIRMED", call("phone_calendar_create", args).getString("code"));
        loseReply = false;
        apps = new PhoneApps(grants, writes, connection, () -> paired, location);
        assertEquals("PHONE_WRITE_UNCONFIRMED", call("phone_calendar_create", args).getString("code"));
        assertEquals(1, executions);
    }

    @Test public void boundedGalleryMetadataAndExplicitEmptyVersusFailure() throws Exception {
        JSONObject result = PhoneAppResults.gallery(PhoneApp.PHOTOS_SEARCH,
                "{\"groups\":[{\"result_type\":\"media\",\"media_ids\":[8,9],\"path\":\"/secret\",\"thumbnail\":\"private\"}]}", 1, 0);
        assertEquals("[8]", result.getJSONObject("data").getJSONArray("groups").getJSONObject(0).getJSONArray("media_ids").toString());
        assertFalse(result.toString().contains("secret"));
        assertFalse(result.toString().contains("private"));
        JSONObject albums = PhoneAppResults.gallery(PhoneApp.PHOTOS_ALBUMS, "[{\"name\":\"a\"},{\"name\":\"b\"}]", 1, 1);
        assertEquals("b", albums.getJSONObject("data").getJSONArray("albums").getJSONObject(0).getString("name"));
        JSONObject empty = express(PhoneApp.EXPRESS_LIST, object(), object("total", 0));
        assertEquals(0, empty.getJSONObject("data").getJSONArray("parcels").length());
        assertFalse(express(PhoneApp.EXPRESS_LIST, object(), object("status", "failed", "total", 0)).getBoolean("ok"));
        assertFalse(express(PhoneApp.EXPRESS_LIST, object(), object()).getBoolean("ok"));
        JSONObject events = PhoneAppResults.calendar("events", "{\"events\":[{\"id\":42}]}", new long[]{1}, 10);
        assertEquals("42", events.getJSONObject("data").getJSONArray("events").getJSONObject(0).getString("eventId"));
        assertFalse(PhoneAppResults.calendar("events", "[]", new long[]{1}, 10).getBoolean("ok"));
    }

    private static JSONObject express(PhoneApp op, JSONObject args, JSONObject result) {
        return PhoneAppResults.express(op, args, new boolean[]{true}, result.toString());
    }

    @Test public void parcelListNeverSharesCodesOrDetailFieldsAndPreservesLongIdentifiers() throws Exception {
        JSONObject row = object("express_id", 9007199254740993L, "tracking_number", "00123", "company_name", "TEST",
                "pickup_code", "0001", "phone", "private", "description", "private", "detail", object("address", "private"));
        JSONObject result = express(PhoneApp.EXPRESS_LIST, object(), object("parcels", new JSONArray().put(row)));
        JSONObject summary = result.getJSONObject("data").getJSONArray("parcels").getJSONObject(0);
        assertEquals(3, summary.length());
        assertEquals("9007199254740993", summary.getString("expressId"));
        assertEquals("00123", summary.getString("trackingNumber"));
        assertEquals("TEST", summary.getString("companyName"));
        assertFalse(result.toString().contains("private"));
        assertFalse(result.toString().contains("0001"));
    }

    @Test public void parcelDetailMustMatchAndOnlyExplicitPickupFieldsAreCodes() throws Exception {
        JSONObject args = object("expressId", "42", "trackingNumber", "00123");
        JSONObject parcel = object("express_id", 42, "tracking_number", "00123", "description", "code 123",
                "code", 123, "address", "private", "phone", "private");
        JSONObject data = object("status", "success", "detail", parcel);
        JSONObject result = express(PhoneApp.EXPRESS_DETAIL, args, data).getJSONObject("data").getJSONObject("parcel");
        assertFalse(result.has("pickupCode"));
        assertFalse(result.toString().contains("private"));
        parcel.put("pickup_code", "00-42");
        assertEquals("00-42", express(PhoneApp.EXPRESS_DETAIL, args, data).getJSONObject("data").getJSONObject("parcel").getString("pickupCode"));
        parcel.put("status", "failed");
        assertFalse(express(PhoneApp.EXPRESS_DETAIL, args, data).getBoolean("ok"));
        parcel.remove("status");
        parcel.put("tracking_number", "other");
        assertFalse(express(PhoneApp.EXPRESS_DETAIL, args, data).getBoolean("ok"));
        assertFalse(express(PhoneApp.EXPRESS_DETAIL, args, object("pickup_code", "no-id")).getBoolean("ok"));
    }

    @Test public void parcelWritesNeedStructuredSuccessAndMatchingTarget() throws Exception {
        JSONObject args = object("trackingNumber", "A123", "companyCode", "TEST");
        JSONObject response = object("status", "success", "tracking_number", "A123", "company_code", "TEST", "pickupCode", "private");
        assertEquals("{\"success\":true}", express(PhoneApp.EXPRESS_ADD, args, response).getJSONObject("data").toString());
        for (JSONObject bad : new JSONObject[]{object(), object("status", "success"), object("tracking_number", "A123"),
                object("status", "success", "tracking_number", "A123", "trackingNumber", "other"),
                object("status", "success", "tracking_number", "A123", "action", "delete"),
                object("status", "success", "tracking_number", "A123", "result", false),
                object("status", "failed", "tracking_number", "A123"), response.put("company_code", "OTHER")}) {
            assertEquals("PHONE_WRITE_UNCONFIRMED", express(PhoneApp.EXPRESS_ADD, args, bad).getString("code"));
        }
        JSONObject target = object("expressId", "42");
        JSONObject receipt = object("status", "success", "data", object("express_id", 42));
        assertTrue(express(PhoneApp.EXPRESS_DELETE, target, receipt).getBoolean("ok"));
        assertEquals("PHONE_WRITE_UNCONFIRMED", PhoneAppResults.express(PhoneApp.EXPRESS_DELETE, target, null, receipt.toString()).getString("code"));
        assertEquals("PHONE_APP_REJECTED", PhoneAppResults.express(PhoneApp.EXPRESS_DELETE, target, new boolean[]{false}, receipt.toString()).getString("code"));
    }

    @Test public void oldParcelGrantNeverAuthorizesAddOrDeleteAndReceiptsContainNoTrackingNumber() throws Exception {
        settings(change("expressRead", true));
        JSONObject add = object("trackingNumber", "TEST00123", "companyCode", "TEST");
        JSONObject delete = object("expressId", "42");
        assertEquals("INVALID_ARGUMENT", call("phone_express_detail", object()).getString("code"));
        assertEquals("PHONE_APPS_DISABLED", call("phone_express_add", add).getString("code"));
        assertEquals("PHONE_APPS_DISABLED", call("phone_express_delete", delete).getString("code"));
        settings(change("expressWrite", true));
        assertEquals("INVALID_ARGUMENT", call("phone_express_add", object("trackingNumber", 1, "companyCode", "TEST")).getString("code"));
        assertEquals("PHONE_APPS_DISABLED", call("phone_express_delete", delete).getString("code"));
        assertEquals(0, executions);
        assertTrue(call("phone_express_add", add).getBoolean("ok"));
        assertTrue(call("phone_express_add", add).getBoolean("ok"));
        assertFalse(writes.getAll().toString().contains("TEST00123"));
        settings(change("expressDelete", true));
        assertEquals("INVALID_ARGUMENT", call("phone_express_delete", object("expressId", "*")).getString("code"));
        assertEquals("REQUEST_CONFLICT", call("phone_express_delete", delete).getString("code"));
        assertEquals(1, executions);
    }

    @Test public void locationHasAnIndependentGrantAndNeverCallsShizuku() throws Exception {
        state = "unsupported";
        String name = "phone_location_current";
        assertThrows(IllegalStateException.class, () -> settings(change("locationRead", true)));
        locationReady = true;
        assertEquals("PHONE_APPS_DISABLED", call(name, object()).getString("code"));
        assertEquals(0, fixes);
        JSONObject grant = settings(change("locationRead", true));
        assertEquals("unsupported", grant.getString("state"));
        assertEquals("locationRead", grant.getJSONArray("supported").getString(0));
        JSONObject list = call("phone_apps_list", object()).getJSONObject("data");
        assertEquals("ready", list.getString("state"));
        assertEquals(name, list.getJSONArray("tools").getString(0));
        assertEquals("INVALID_ARGUMENT", call(name, object("accuracy", "fine")).getString("code"));
        assertEquals("WGS84", call(name, object()).getJSONObject("data").getString("coordinateSystem"));
        locationReady = false;
        assertEquals("PHONE_LOCATION_PERMISSION", call(name, object()).getString("code"));
        assertEquals(0, call("phone_apps_list", object()).getJSONObject("data").getJSONArray("tools").length());
        locationReady = true;
        beforeFix = () -> paired = false;
        assertEquals("PHONE_APPS_DISABLED", call(name, object()).getString("code"));
        settings(change("locationRead", false));
        assertEquals(0, executions);
        assertTrue(writes.getAll().isEmpty());
    }

    @Test public void cityWeatherAlwaysReturnsBooleanFalseAndRejectsUnconfirmedLocation() throws Exception {
        JSONObject data = object("city", "北京", "realtime", object(), "forecast", new JSONArray());
        assertFalse(PhoneAppResults.weather(data.toString()).getBoolean("ok"));
        for (Object value : new Object[]{true, "true", "unknown"}) {
            assertFalse(PhoneAppResults.weather(data.put("isLocate", value).toString()).getBoolean("ok"));
        }
        for (Object value : new Object[]{false, "false"}) {
            JSONObject reply = PhoneAppResults.weather(data.put("isLocate", value).toString());
            assertEquals(Boolean.FALSE, reply.getJSONObject("data").get("isLocate"));
        }
    }

    @Test public void appFunctionsAreOptionalOnOlderAndroid() {
        assertEquals("unsupported", new PhoneAppConnection(RuntimeEnvironment.getApplication()).state());
    }
}
