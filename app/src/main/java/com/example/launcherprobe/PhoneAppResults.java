package com.example.launcherprobe;

import static com.example.launcherprobe.BotHostUiProtocol.object;
import static com.example.launcherprobe.PhoneApps.error;
import static com.example.launcherprobe.PhoneApps.success;

import org.json.JSONArray;
import org.json.JSONObject;
import org.json.JSONTokener;

import java.util.Iterator;
import java.util.Set;

/** Xiaomi returns several different JSON envelopes inside AppFunction return values. */
final class PhoneAppResults {
    private PhoneAppResults() {}

    private static JSONArray rows(Object value, String... names) {
        if (value instanceof JSONArray array) return array;
        if (!(value instanceof JSONObject obj)) return null;
        for (String name : names) {
            JSONArray array = obj.optJSONArray(name);
            if (array != null) return array;
        }
        for (String key : new String[]{"data", "result", "payload", "content"}) {
            if (obj.opt(key) instanceof JSONArray array) return array;
            if (obj.opt(key) instanceof JSONObject nested) {
                for (String name : names) if (nested.optJSONArray(name) != null) return nested.optJSONArray(name);
            }
        }
        return null;
    }

    private static Object parse(String raw) throws Exception {
        if (raw == null || raw.length() > 2_000_000) throw new IllegalArgumentException();
        JSONTokener tokener = new JSONTokener(raw);
        Object result = tokener.nextValue();
        if (tokener.nextClean() != 0 || (result instanceof JSONObject obj && obj.has("error"))) {
            throw new IllegalArgumentException();
        }
        return result;
    }

    static JSONObject calendar(String field, String raw, long[] total, int limit) throws Exception {
        Object value = parse(raw);
        JSONArray rows = rows(value, field, "items", "list", "results");
        if (rows == null || (total != null && (total.length != 1 || total[0] < rows.length()
                || (total[0] > 0 && rows.length() == 0)))) return error("PHONE_APP_REJECTED");
        if (!"events".equals(field)) return success(object(field, rows));
        if (total == null) return error("PHONE_APP_REJECTED");
        JSONArray events = new JSONArray();
        for (int i = 0; i < Math.min(limit, rows.length()); i++) {
            JSONObject event = rows.getJSONObject(i);
            String id = null;
            for (String key : new String[]{"eventId", "event_id", "id", "_id"}) {
                if (!event.isNull(key)) {
                    id = event.getString(key);
                    break;
                }
            }
            if (id == null || id.isBlank()) return error("PHONE_APP_REJECTED");
            events.put(event.put("eventId", id));
        }
        return success(object("events", events, "total", total[0]));
    }

    private static final Set<String> GALLERY_FIELDS = Set.of(
            "id", "name", "title", "type", "result_type", "count", "total", "size",
            "collection_id", "collectionId", "collection_name", "collectionName", "album_id", "albumId",
            "album_name", "albumName", "media_count", "mediaCount", "imageCount", "media_id", "mediaId",
            "media_ids", "mediaIds", "ids", "image_id", "imageId", "photo_id", "photoId",
            "date", "dateTaken", "timestamp", "mimeType", "mime_type",
            "media_items", "items", "media", "images", "photos", "results", "media_list", "data", "result");

    // Never return path fields, thumbnails, file URIs or the underlying image.
    private static Object metadata(Object value, int limit, int depth) throws Exception {
        if (depth > 5) return null;
        if (value instanceof JSONObject obj) {
            JSONObject clean = new JSONObject();
            for (Iterator<String> it = obj.keys(); it.hasNext();) {
                String key = it.next();
                if (GALLERY_FIELDS.contains(key)) clean.put(key, metadata(obj.opt(key), limit, depth + 1));
            }
            return clean;
        }
        if (value instanceof JSONArray array) {
            JSONArray clean = new JSONArray();
            for (int i = 0; i < Math.min(array.length(), limit); i++) {
                Object item = metadata(array.opt(i), limit, depth + 1);
                if (item != null) clean.put(item);
            }
            return clean;
        }
        if (value instanceof Number) return value;
        if (value instanceof String text && text.length() <= 300 && !text.startsWith("/")
                && !text.contains("://") && !text.startsWith("data:")) return text;
        return null;
    }

    static JSONObject gallery(PhoneApp op, String raw, int limit, int offset) throws Exception {
        Object value = parse(raw);
        boolean search = op == PhoneApp.PHOTOS_SEARCH;
        JSONArray result = search ? rows(value, "groups")
                : rows(value, "collections", "albums", "list", "items", "album_list", "groups");
        if (result == null) return error("PHONE_APP_REJECTED");
        JSONArray page = new JSONArray();
        for (int i = offset; i < result.length() && page.length() < limit; i++) {
            Object item = metadata(result.opt(i), limit, 0);
            if (item != null) page.put(item);
        }
        return success(object(search ? "groups" : "albums", page, "total", result.length()));
    }

    static JSONObject weather(String raw) throws Exception {
        JSONObject data = (JSONObject) parse(raw);
        if (data.optBoolean("isLocate", true) || data.optString("city").isBlank()
                || data.optJSONObject("realtime") == null || data.optJSONArray("forecast") == null) {
            return error("PHONE_APP_REJECTED");
        }
        // Xiaomi also returns the string "false", which is truthy in JavaScript.
        return success(data.put("isLocate", false));
    }

    private static String scalar(JSONObject row, String... names) {
        for (String name : names) {
            Object value = row.opt(name);
            if (!(value instanceof String || value instanceof Long || value instanceof Integer)) continue;
            String text = value.toString();
            if (!text.isBlank() && text.length() <= 500 && !"null".equalsIgnoreCase(text)) return text;
        }
        return null;
    }

    private static final String[] IDS = {"express_id", "expressId", "id"};
    private static final String[] TRACKING = {"tracking_number", "trackingNumber", "tracking_no", "trackingNo",
            "express_number", "expressNumber", "mailNo", "mail_no", "waybill_no", "waybillNo", "waybillNumber", "logistics_no"};
    private static final String[] COMPANIES = {"company_code", "companyCode"};

    private static boolean matches(JSONObject row, String expected, String... keys) {
        if (expected == null) return true;
        for (String key : keys) if (row.has(key) && !expected.equals(scalar(row, key))) return false;
        return true;
    }

    private static boolean consistent(JSONObject row, JSONObject args) {
        return matches(row, args.optString("expressId", null), IDS)
                && matches(row, args.optString("trackingNumber", null), TRACKING)
                && matches(row, args.optString("companyCode", null), COMPANIES)
                && !row.has("error") && (!row.has("success") || Boolean.TRUE.equals(row.opt("success")));
    }

    // The existing phone:read grant may list parcels, not bulk-read descriptions or pickup codes.
    private static JSONObject parcelSummary(JSONObject row) {
        return object("expressId", scalar(row, IDS), "trackingNumber", scalar(row, TRACKING),
                "companyCode", scalar(row, COMPANIES), "companyName", scalar(row, "company_name", "companyName", "company"),
                "state", scalar(row, "express_status", "expressStatus", "state", "status_desc", "statusDesc"));
    }

    private static JSONObject parcelDetail(JSONObject row) throws Exception {
        JSONObject parcel = parcelSummary(row);
        parcel.put("latestMessage", scalar(row, "latest_message", "latestMessage", "description"));
        parcel.put("pickupCode", scalar(row, "pickup_code", "pickupCode", "fetch_code", "fetchCode", "take_code", "takeCode",
                "pick_code", "pickCode", "extract_code", "extractCode", "取件码", "提货码"));
        JSONArray traces = rows(row, "traces", "tracks", "history", "logistics");
        if (traces != null) {
            JSONArray history = new JSONArray();
            for (int i = 0; i < Math.min(traces.length(), 30); i++) {
                JSONObject event = traces.optJSONObject(i);
                if (event == null) continue;
                String message = scalar(event, "description", "context", "message", "content");
                if (message != null) history.put(object("time", scalar(event, "time", "timestamp"), "message", message));
            }
            if (history.length() > 0) parcel.put("history", history);
        }
        return success(object("parcel", parcel));
    }

    static JSONObject express(PhoneApp op, JSONObject args, boolean[] ack, String raw) {
        String uncertain = op.write ? "PHONE_WRITE_UNCONFIRMED" : "PHONE_APP_REJECTED";
        if (ack == null || ack.length != 1) return error(uncertain);
        if (!ack[0]) return error("PHONE_APP_REJECTED");
        try {
            JSONObject data = (JSONObject) parse(raw);
            if (!"success".equalsIgnoreCase(data.optString("status", op.write ? "" : "success"))
                    || !consistent(data, args)) return error(uncertain);
            if (op == PhoneApp.EXPRESS_COMPANIES) return success(object("companies", data.getJSONArray("companies")));
            if (op == PhoneApp.EXPRESS_LIST) return parcels(data);
            JSONObject row = data;
            for (String key : new String[]{"data", "express", "detail", "result", "parcel", "express_info"}) {
                JSONObject nested = data.optJSONObject(key);
                if (nested == null) {
                    if (op.write && data.has(key)) return error(uncertain);
                    continue;
                }
                if (row != data || !consistent(nested, args)
                        || !"success".equalsIgnoreCase(nested.optString("status", "success"))) return error(uncertain);
                row = nested;
            }
            // An empty ack, count or message is not evidence that this parcel was read or changed.
            if (!(args.has("expressId") && scalar(row, IDS) != null)
                    && !(args.has("trackingNumber") && scalar(row, TRACKING) != null)) return error(uncertain);
            if (op == PhoneApp.EXPRESS_DETAIL) return parcelDetail(row);
            String action = op == PhoneApp.EXPRESS_ADD ? "add" : "delete";
            if (!matches(data, action, "action") || !matches(row, action, "action") || data.has("reason") || row.has("reason")) {
                return error(uncertain);
            }
            return success(object("success", true));
        } catch (Exception malformed) {
            return error(uncertain);
        }
    }

    private static JSONObject parcels(JSONObject data) {
        JSONArray parcels = rows(data, "expresses", "express_list", "expressList", "deliveries", "packages",
                "parcels", "items", "list", "logistics", "shipments", "records", "express", "orders");
        int count = data.optInt("total", data.optInt("count", -1));
        if (parcels == null && count == 0) parcels = new JSONArray();
        if (parcels == null || (count > 0 && parcels.length() == 0) || (count >= 0 && count < parcels.length())) {
            return error("PHONE_APP_REJECTED");
        }
        JSONArray summaries = new JSONArray();
        for (int i = 0; i < parcels.length(); i++) {
            JSONObject row = parcels.optJSONObject(i);
            if (row == null) return error("PHONE_APP_REJECTED");
            JSONObject summary = parcelSummary(row);
            if (summary.length() == 0) return error("PHONE_APP_REJECTED");
            summaries.put(summary);
        }
        return success(object("parcels", summaries, "total", count < 0 ? parcels.length() : count));
    }
}
