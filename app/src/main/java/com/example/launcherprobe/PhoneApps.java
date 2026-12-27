package com.example.launcherprobe;

import static com.example.launcherprobe.BotHostUiProtocol.object;

import android.content.SharedPreferences;
import android.os.SystemClock;

import org.json.JSONArray;
import org.json.JSONObject;

import java.time.OffsetDateTime;
import java.time.format.DateTimeParseException;
import java.util.HashSet;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.CompletableFuture;
import java.util.function.BooleanSupplier;

/** One instance in the default process, shared by local settings and all Host generations. */
final class PhoneApps {
    private static final String ENABLED = "phone_apps_enabled";
    private static final String BINDING = "phone_apps_binding";
    private static final String LIST = "phone_apps_list";
    private static final String LOCATION = "locationRead";
    private static final String CURRENT = "phone_location_current";
    private final PhoneLocation location;
    private volatile long locationGeneration;
    private final SharedPreferences grants;
    private final PhoneWriteReceipts receipts;
    private final PhoneAppConnection connection;
    private final BooleanSupplier paired;
    private CompletableFuture<JSONObject> discovery;

    PhoneApps(SharedPreferences grants, SharedPreferences writes, PhoneAppConnection connection, BooleanSupplier paired,
              PhoneLocation location) {
        this.location = location;
        this.grants = grants;
        this.paired = paired;
        this.receipts = new PhoneWriteReceipts(writes);
        this.connection = connection;
    }

    static boolean validFrame(JSONObject frame) {
        JSONObject actor = frame.optJSONObject("context");
        JSONObject call = frame.optJSONObject("arguments");
        return actor != null && actor.length() == 2 && "center".equals(actor.opt("kind"))
                && actor.opt("deviceId") instanceof String id && !id.isBlank()
                && call != null && call.opt("name") instanceof String && call.optJSONObject("args") != null;
    }

    static JSONObject error(String code) {
        return object("ok", false, "code", code);
    }

    static JSONObject success(JSONObject data) {
        return object("ok", true, "data", data);
    }

    // Part of the same commit as the Host credentials. A stale settings page cannot enable a new Center.
    void resetBinding(SharedPreferences.Editor editor) {
        editor.remove(ENABLED).putString(BINDING, UUID.randomUUID().toString());
    }

    private Set<String> enabled() {
        return grants.getStringSet(ENABLED, Set.of());
    }

    private String binding() {
        return grants.getString(BINDING, "original");
    }

    private synchronized CompletableFuture<JSONObject> discover() {
        if (discovery == null || discovery.isDone()) {
            discovery = CompletableFuture.supplyAsync(() -> {
                String state = connection.state();
                if (!"available".equals(state)) return object("state", state);
                try {
                    return connection.call(service -> {
                        String result = service.availableTools();
                        if (result == null) return object("state", "unavailable");
                        JSONArray tools = new JSONArray(result);
                        return object("state", tools.length() == 0 ? "unsupported" : "ready", "tools", tools);
                    });
                } catch (Exception failure) {
                    return object("state", "unavailable");
                }
            });
        }
        return discovery;
    }

    private static Set<String> available(JSONObject status) {
        Set<String> tools = new HashSet<>();
        JSONArray names = status.optJSONArray("tools");
        if (names != null) {
            for (int i = 0; i < names.length(); i++) tools.add(names.optString(i));
        }
        return tools;
    }

    // Called on the Host control queue; disabling never requires an online Host or a working Shizuku.
    CompletableFuture<JSONObject> settings(JSONObject input, boolean paired, boolean running) {
        String binding = binding();
        if (input != null && input.length() != 0) {
            Set<String> groups = new HashSet<>(enabled());
            if (input.length() != 3 || !(input.opt("group") instanceof String group)
                    || !(input.opt("enabled") instanceof Boolean enable) || !binding.equals(input.opt("binding"))
                    || (!LOCATION.equals(group) && java.util.Arrays.stream(PhoneApp.values()).noneMatch(op -> op.group.equals(group)))) {
                throw new IllegalArgumentException("应用共享设置已失效，请刷新");
            }
            if (enable) {
                if (LOCATION.equals(group)) {
                    if (!paired || !location.ready()) throw new IllegalStateException("请先完成中心配对、授予位置权限并开启系统定位");
                } else if (!paired || !"available".equals(connection.state())) {
                    throw new IllegalStateException("请先完成中心配对和 Shizuku 授权");
                }
                groups.add(group);
            } else {
                groups.remove(group);
                if (LOCATION.equals(group)) locationGeneration++;
            }
            if (!grants.edit().putStringSet(ENABLED, groups).commit()) {
                // SharedPreferences also mutates its in-memory copy on a failed commit.
                groups.remove(group);
                grants.edit().putStringSet(ENABLED, groups).apply();
                throw new IllegalStateException("未能保存应用共享设置，请刷新");
            }
        }
        return discover().thenApply(status -> {
            if (!binding.equals(binding())) throw new IllegalStateException("中心绑定已更新，请刷新");
            Set<String> supported = new HashSet<>();
            if (location.ready()) supported.add(LOCATION);
            Set<String> tools = available(status);
            for (PhoneApp op : PhoneApp.values()) if (tools.contains(op.tool)) supported.add(op.group);
            return object("state", status.optString("state"), "enabled", new JSONArray(enabled()),
                    "supported", new JSONArray(supported), "binding", binding, "paired", paired, "running", running);
        });
    }

    private JSONObject list() throws Exception {
        if (enabled().isEmpty()) return success(object("state", "disabled", "tools", new JSONArray()));
        if (!paired.getAsBoolean()) return success(object("state", "unpaired", "tools", new JSONArray()));
        JSONObject status = enabled().equals(Set.of(LOCATION)) ? object("state", "unavailable")
                : discover().completeOnTimeout(object("state", "unavailable"), 12, java.util.concurrent.TimeUnit.SECONDS).get();
        if (!paired.getAsBoolean()) return success(object("state", "unpaired", "tools", new JSONArray()));
        Set<String> supported = available(status);
        Set<String> groups = enabled();
        JSONArray tools = new JSONArray();
        for (PhoneApp op : PhoneApp.values()) {
            if (groups.contains(op.group) && supported.contains(op.tool)) tools.put(op.tool);
        }
        if (groups.contains(LOCATION) && location.ready()) tools.put(CURRENT);
        String state = tools.length() > 0 ? "ready" : status.optString("state");
        if (groups.isEmpty()) state = "disabled";
        else if ("ready".equals(state) && tools.length() == 0) state = "unsupported";
        return success(object("state", state, "tools", tools));
    }

    static boolean validTimes(JSONObject args) {
        if (!args.has("startTime") && !args.has("endTime")) return true;
        try {
            return OffsetDateTime.parse(args.optString("startTime")).isBefore(OffsetDateTime.parse(args.optString("endTime")));
        } catch (DateTimeParseException invalid) {
            return false;
        }
    }

    JSONObject execute(JSONObject call, BooleanSupplier active) {
        try {
            String name = call.getString("name");
            JSONObject args = call.getJSONObject("args");
            if (LIST.equals(name)) return list();
            if (CURRENT.equals(name)) {
                if (args.length() != 0 || call.length() != 2) return error("INVALID_ARGUMENT");
                long generation = locationGeneration;
                String binding = binding();
                BooleanSupplier allowed = () -> active.getAsBoolean() && paired.getAsBoolean()
                        && binding.equals(binding()) && generation == locationGeneration && enabled().contains(LOCATION);
                if (!allowed.getAsBoolean()) return error(active.getAsBoolean() ? "PHONE_APPS_DISABLED" : "PHONE_LOCATION_CANCELLED");
                JSONObject reply = location.current(allowed);
                if (!active.getAsBoolean()) return error("PHONE_LOCATION_CANCELLED");
                return allowed.getAsBoolean() ? reply : error("PHONE_APPS_DISABLED");
            }
            PhoneApp op = PhoneApp.find(name);
            if (!enabled().contains(op.group)) return error("PHONE_APPS_DISABLED");
            if (!op.validExpressArgs(args) || !validTimes(args) || (op.write && !call.optString("writeKey").matches("[a-f0-9]{64}"))) {
                return error("INVALID_ARGUMENT");
            }
            // A frozen Host can deliver an old frame before its cancellation. Never restart its clock.
            long now = SystemClock.elapsedRealtime();
            long remaining = op.write ? call.optLong("expiresAt") - System.currentTimeMillis() : 15_000;
            if (remaining <= 0) return error("PHONE_APPS_UNAVAILABLE");
            String state = connection.state();
            if ("unsupported".equals(state)) return error("PHONE_APP_UNSUPPORTED");
            if (!"available".equals(state)) return error("PHONE_APPS_UNAVAILABLE");
            long deadline = now + Math.min(remaining, 15_000);
            String binding = binding();
            return connection.call(service -> {
                if (!active.getAsBoolean() || !paired.getAsBoolean()
                        || !binding.equals(binding()) || !enabled().contains(op.group)) return error("PHONE_APPS_DISABLED");
                if (SystemClock.elapsedRealtime() >= deadline) return error("PHONE_APPS_UNAVAILABLE");
                String key = binding + ":" + call.optString("writeKey");
                if (op.write) {
                    JSONObject previous = receipts.reserve(key, op, args);
                    if (previous != null) return previous;
                }
                try {
                    JSONObject reply = !active.getAsBoolean() || (op.write && !paired.getAsBoolean())
                            || !binding.equals(binding()) || !enabled().contains(op.group)
                            ? error("PHONE_APPS_DISABLED")
                            : new JSONObject(service.execute(name, args.toString(), deadline));
                    if (op.write && !"PHONE_WRITE_UNCONFIRMED".equals(reply.optString("code"))) {
                        receipts.finish(key, reply);
                    }
                    return reply;
                } catch (Exception lost) {
                    return error(op.write ? "PHONE_WRITE_UNCONFIRMED" : "PHONE_APPS_UNAVAILABLE");
                }
            });
        } catch (Exception unavailable) {
            return error("PHONE_APPS_UNAVAILABLE");
        }
    }
}
