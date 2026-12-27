package com.example.launcherprobe;

import static com.example.launcherprobe.BotHostUiProtocol.object;
import static com.example.launcherprobe.PhoneApps.error;
import static com.example.launcherprobe.PhoneApps.success;

import android.annotation.SuppressLint;
import android.app.appfunctions.AppFunctionException;
import android.app.appfunctions.AppFunctionManager;
import android.app.appfunctions.ExecuteAppFunctionRequest;
import android.app.appfunctions.ExecuteAppFunctionResponse;
import android.app.appsearch.GenericDocument;
import android.content.Context;
import android.content.pm.PackageManager;
import android.os.Binder;
import android.os.CancellationSignal;
import android.os.OutcomeReceiver;
import android.os.Process;
import android.os.SystemClock;

import androidx.annotation.RequiresApi;

import org.json.JSONArray;
import org.json.JSONObject;

import java.nio.charset.StandardCharsets;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.TimeoutException;

/** Non-exported Shizuku UserService for the primary Android user. No general AppFunctions IPC. */
@RequiresApi(36)
public final class PhoneAppService extends IPhoneApps.Stub {
    private static final String RET = ExecuteAppFunctionResponse.PROPERTY_RETURN_VALUE;
    private static final String NOTE_SCHEMA = "com.google.android.appfunctions.schema.notes.v1.";
    private final Context context;
    private final int owner;

    public PhoneAppService(Context context) {
        this.context = context;
        owner = context.getApplicationInfo().uid;
    }

    private void enforceCaller() {
        if (Binder.getCallingUid() != owner || owner < Process.FIRST_APPLICATION_UID
                || owner > Process.LAST_APPLICATION_UID || Process.myUid() != Process.SHELL_UID) {
            throw new SecurityException();
        }
    }

    private AppFunctionManager manager() throws Exception {
        Context shell = context.createPackageContext("com.android.shell", 0);
        if (shell.getApplicationInfo().uid != Process.myUid() || !"com.android.shell".equals(shell.getPackageName())
                || shell.checkSelfPermission("android.permission.EXECUTE_APP_FUNCTIONS") != PackageManager.PERMISSION_GRANTED) {
            throw new SecurityException();
        }
        return shell.getSystemService(AppFunctionManager.class);
    }

    @Override public void destroy() {
        int caller = Binder.getCallingUid();
        if (caller == owner || caller == Process.SHELL_UID) System.exit(0);
    }

    @Override public String availableTools() {
        enforceCaller();
        long identity = Binder.clearCallingIdentity();
        try {
            AppFunctionManager manager = manager();
            JSONArray tools = new JSONArray();
            long deadline = SystemClock.elapsedRealtime() + 5_000;
            for (PhoneApp op : PhoneApp.values()) {
                CompletableFuture<Boolean> enabled = new CompletableFuture<>();
                manager.isAppFunctionEnabled(op.functionId, op.packageName, Runnable::run,
                        new OutcomeReceiver<>() {
                            @Override public void onResult(Boolean value) { enabled.complete(value); }
                            @Override public void onError(Exception e) { enabled.complete(false); }
                        });
                if (enabled.get(deadline - SystemClock.elapsedRealtime(), TimeUnit.MILLISECONDS)) tools.put(op.tool);
            }
            return tools.toString();
        } catch (Exception unavailable) {
            return null;
        } finally {
            Binder.restoreCallingIdentity(identity);
        }
    }

    @SuppressLint("MissingPermission") // manager() verifies the UserService's shell attribution and permission.
    @Override public String execute(String operation, String argumentsJson, long deadlineMs) {
        enforceCaller();
        long identity = Binder.clearCallingIdentity();
        boolean writing = false;
        try {
            PhoneApp op = PhoneApp.find(operation);
            JSONObject args = new JSONObject(argumentsJson);
            if (!op.validExpressArgs(args)) return error("INVALID_ARGUMENT").toString();
            AppFunctionManager manager = manager();
            ExecuteAppFunctionRequest request = new ExecuteAppFunctionRequest.Builder(op.packageName, op.functionId)
                    .setParameters(parameters(op, args)).build();
            long remaining = Math.min(9_000, deadlineMs - SystemClock.elapsedRealtime());
            if (remaining <= 0) return error("PHONE_APPS_UNAVAILABLE").toString();
            CompletableFuture<ExecuteAppFunctionResponse> future = new CompletableFuture<>();
            CancellationSignal signal = new CancellationSignal();
            writing = op.write;
            manager.executeAppFunction(request, Runnable::run, signal, new OutcomeReceiver<>() {
                @Override public void onResult(ExecuteAppFunctionResponse response) { future.complete(response); }
                @Override public void onError(AppFunctionException error) { future.completeExceptionally(error); }
            });
            ExecuteAppFunctionResponse response;
            try {
                response = future.get(remaining, TimeUnit.MILLISECONDS);
            } catch (InterruptedException | TimeoutException failure) {
                signal.cancel();
                throw failure;
            } catch (ExecutionException failure) {
                if (failure.getCause() instanceof AppFunctionException api) {
                    switch (api.getErrorCode()) {
                        case AppFunctionException.ERROR_FUNCTION_NOT_FOUND:
                        case AppFunctionException.ERROR_DISABLED:
                            return error("PHONE_APP_UNSUPPORTED").toString();
                        case AppFunctionException.ERROR_INVALID_ARGUMENT:
                            return error("INVALID_ARGUMENT").toString();
                        case AppFunctionException.ERROR_DENIED:
                        case AppFunctionException.ERROR_ENTERPRISE_POLICY_DISALLOWED:
                            return error("PHONE_APP_REJECTED").toString();
                        case AppFunctionException.ERROR_APP_UNKNOWN_ERROR:
                        case AppFunctionException.ERROR_CANCELLED:
                        case AppFunctionException.ERROR_SYSTEM_ERROR:
                            throw failure;
                    }
                }
                throw failure;
            }
            String result = decode(op, args, response.getResultDocument()).toString();
            if (result.getBytes(StandardCharsets.UTF_8).length > 160 * 1024) {
                return error(writing ? "PHONE_WRITE_UNCONFIRMED" : "RESPONSE_TOO_LARGE").toString();
            }
            return result;
        } catch (Exception failure) {
            return error(writing ? "PHONE_WRITE_UNCONFIRMED" : "PHONE_APPS_UNAVAILABLE").toString();
        } finally {
            Binder.restoreCallingIdentity(identity);
        }
    }

    private static GenericDocument strings(String... pairs) {
        GenericDocument.Builder<?> builder = new GenericDocument.Builder<>("", "", "");
        for (int i = 0; i < pairs.length; i += 2) {
            if (pairs[i + 1] != null) builder.setPropertyString(pairs[i], pairs[i + 1]);
        }
        return builder.build();
    }

    private static GenericDocument note(String key, GenericDocument.Builder<?> input) {
        return new GenericDocument.Builder<>("", "", "").setPropertyDocument(key, input.build()).build();
    }

    private static GenericDocument parameters(PhoneApp op, JSONObject args) throws Exception {
        int limit = args.optInt("limit", 10);
        return switch (op) {
            case NOTES_SEARCH -> {
                GenericDocument.Builder<?> query = new GenericDocument.Builder<>("", "", NOTE_SCHEMA + "FindNotesParams");
                query.setPropertyLong("maxCount", limit);
                if (args.has("query")) query.setPropertyString("query", args.getString("query"));
                yield note("findNotesParams", query);
            }
            case NOTES_GET -> strings("noteIds", args.getString("noteId"));
            case NOTES_CREATE -> note("createNoteParams",
                    new GenericDocument.Builder<>("", "", NOTE_SCHEMA + "CreateNoteParams")
                            .setPropertyString("title", args.getString("title"))
                            .setPropertyString("content", args.getString("content")));
            case CALENDAR_QUERY -> strings("startTime", args.getString("startTime"), "endTime", args.getString("endTime"),
                    "keyword", args.optString("keyword", null), "maxResults", String.valueOf(limit));
            case CALENDAR_HOLIDAYS, CALENDAR_FESTIVALS -> strings("year", String.valueOf(args.getInt("year")),
                    "month", args.optString("month", null), "name", args.optString("name", null));
            case CALENDAR_CREATE -> strings("title", args.getString("title"), "startTime", args.getString("startTime"),
                    "endTime", args.getString("endTime"), "isAllDay", "false", "description", args.optString("description", null),
                    "reminder", "-1", "needAlarm", "false", "needCountdown", "false");
            case CALENDAR_RENAME -> strings("eventId", args.getString("eventId"), "title", args.getString("title"));
            case CALENDAR_DELETE -> strings("eventId", args.getString("eventId"));
            case PHOTOS_ALBUMS -> strings();
            case PHOTOS_SEARCH -> new GenericDocument.Builder<>("", "", "")
                    .setPropertyString("query", args.getString("query")).setPropertyLong("limit", limit).build();
            case WEATHER_QUERY, WEATHER_ALERTS -> strings("city", args.getString("city"), "isLocate", "false");
            case EXPRESS_LIST -> strings("action", "list");
            case EXPRESS_COMPANIES -> strings("action", "search_company", "keyword", args.getString("keyword"));
            case EXPRESS_DETAIL -> strings("action", "get_detail", "express_id", args.optString("expressId", null),
                    "tracking_number", args.optString("trackingNumber", null));
            // Trial mappings: manageExpress discovery does not attest individual actions. Never retry variants.
            case EXPRESS_ADD -> strings("action", "add", "tracking_number", args.getString("trackingNumber"),
                    "company_code", args.getString("companyCode"));
            case EXPRESS_DELETE -> strings("action", "delete", "express_id", args.getString("expressId"));
        };
    }

    private static JSONObject decode(PhoneApp op, JSONObject args, GenericDocument result) throws Exception {
        int limit = args.optInt("limit", 10);
        return switch (op) {
            case NOTES_SEARCH, NOTES_GET -> {
                GenericDocument[] notes = result.getPropertyDocumentArray(RET);
                if (notes == null) {
                    Object raw = result.getProperty(RET);
                    if (raw == null || !raw.getClass().isArray() || java.lang.reflect.Array.getLength(raw) != 0) {
                        throw new IllegalStateException();
                    }
                    notes = new GenericDocument[0];
                }
                JSONArray items = new JSONArray();
                for (GenericDocument note : notes) {
                    String id = note.getPropertyString("id");
                    if (id == null || id.isBlank()) throw new IllegalStateException();
                    boolean get = op == PhoneApp.NOTES_GET;
                    if (get && !id.equals(args.getString("noteId"))) throw new IllegalStateException();
                    items.put(object("id", id, "title", note.getPropertyString("title"),
                            "content", get ? note.getPropertyString("content") : null));
                    if (items.length() >= limit) break;
                }
                yield success(object("notes", items));
            }
            case NOTES_CREATE -> {
                GenericDocument note = result.getPropertyDocument(RET);
                String id = note.getPropertyString("id");
                if (id == null || id.isBlank() || !args.getString("title").equals(note.getPropertyString("title"))) {
                    yield error("PHONE_WRITE_UNCONFIRMED");
                }
                yield success(object("noteId", id));
            }
            case CALENDAR_CREATE, CALENDAR_RENAME, CALENDAR_DELETE -> {
                GenericDocument ack = result.getPropertyDocument(RET);
                if (ack.getPropertyBooleanArray("success") == null) yield error("PHONE_WRITE_UNCONFIRMED");
                if (!ack.getPropertyBoolean("success")) yield error("PHONE_APP_REJECTED");
                yield success(object("success", true, "eventId", args.optString("eventId", null)));
            }
            case CALENDAR_QUERY, CALENDAR_HOLIDAYS, CALENDAR_FESTIVALS -> {
                String field = switch (op) {
                    case CALENDAR_QUERY -> "events";
                    case CALENDAR_HOLIDAYS -> "legalHolidays";
                    default -> "festivals";
                };
                GenericDocument doc = result.getPropertyDocument(RET);
                yield PhoneAppResults.calendar(field, doc.getPropertyString(field), doc.getPropertyLongArray("total"), limit);
            }
            case PHOTOS_ALBUMS, PHOTOS_SEARCH -> PhoneAppResults.gallery(op, result.getPropertyString(RET), limit, args.optInt("offset", 0));
            case WEATHER_QUERY -> PhoneAppResults.weather(result.getPropertyString(RET));
            case WEATHER_ALERTS -> {
                String alerts = result.getPropertyString(RET);
                if (alerts == null || alerts.isBlank()) yield error("PHONE_APP_REJECTED");
                yield success(object("alerts", alerts));
            }
            case EXPRESS_LIST, EXPRESS_COMPANIES, EXPRESS_DETAIL, EXPRESS_ADD, EXPRESS_DELETE -> {
                GenericDocument reply = result.getPropertyDocument(RET);
                yield PhoneAppResults.express(op, args, reply.getPropertyBooleanArray("success"), reply.getPropertyString("resultJson"));
            }
        };
    }
}
