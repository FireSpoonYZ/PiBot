package com.example.launcherprobe;

import static com.example.launcherprobe.BotHostUiProtocol.object;

import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Base64;
import java.util.Map;
import java.util.TreeSet;

/** Commit before crossing Binder. An interrupted write is never silently replayed. */
final class PhoneWriteReceipts {
    private static final int CAPACITY = 256;
    private final SharedPreferences store;

    PhoneWriteReceipts(SharedPreferences store) {
        this.store = store;
    }

    private static String fingerprint(PhoneApp op, JSONObject args) throws Exception {
        JSONArray values = new JSONArray().put(op.tool);
        TreeSet<String> keys = new TreeSet<>();
        args.keys().forEachRemaining(keys::add);
        for (String key : keys) values.put(key).put(args.get(key));
        byte[] bytes = MessageDigest.getInstance("SHA-256").digest(values.toString().getBytes(StandardCharsets.UTF_8));
        return Base64.getEncoder().encodeToString(bytes);
    }

    // The store contains hashes and minimal receipts (success/ID) only, never titles or content.
    synchronized JSONObject reserve(String key, PhoneApp op, JSONObject args) throws Exception {
        String hash = fingerprint(op, args);
        String existing = store.getString(key, null);
        if (existing != null) {
            JSONObject record = new JSONObject(existing);
            if (!hash.equals(record.getString("hash"))) return PhoneApps.error("REQUEST_CONFLICT");
            return record.has("reply") ? record.getJSONObject("reply") : PhoneApps.error("PHONE_WRITE_UNCONFIRMED");
        }
        SharedPreferences.Editor editor = store.edit();
        Map<String, ?> records = store.getAll();
        if (records.size() >= CAPACITY) {
            String oldest = null;
            long time = Long.MAX_VALUE;
            for (Map.Entry<String, ?> entry : records.entrySet()) {
                JSONObject record = new JSONObject((String) entry.getValue());
                long at = record.getLong("at");
                if (at < time && (record.has("reply") || at < System.currentTimeMillis() - 86_400_000L)) {
                    time = at;
                    oldest = entry.getKey();
                }
            }
            if (oldest == null) return PhoneApps.error("RUNTIME_BUSY");
            editor.remove(oldest);
        }
        JSONObject pending = object("hash", hash, "at", System.currentTimeMillis());
        if (!editor.putString(key, pending.toString()).commit()) return PhoneApps.error("PHONE_APPS_UNAVAILABLE");
        return null;
    }

    synchronized void finish(String key, JSONObject reply) throws Exception {
        JSONObject record = new JSONObject(store.getString(key, ""));
        record.put("reply", reply);
        // A crash before this flush still leaves the durable reservation in place.
        store.edit().putString(key, record.toString()).apply();
    }
}
