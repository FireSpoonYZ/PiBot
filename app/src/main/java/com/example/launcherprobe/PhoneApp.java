package com.example.launcherprobe;

import org.json.JSONObject;

import java.util.Set;

/** Both ends of the private Binder use this closed table. No model-supplied action or function ID. */
enum PhoneApp {
    NOTES_SEARCH("notesRead", App.NOTES, "findNotes"),
    NOTES_GET("notesRead", App.NOTES, "getNotes"),
    NOTES_CREATE("notesCreate", App.NOTES, "createNote"),
    CALENDAR_QUERY("calendarRead", App.CALENDAR, "queryEvents"),
    CALENDAR_HOLIDAYS("calendarRead", App.CALENDAR, "queryLegalHolidays"),
    CALENDAR_FESTIVALS("calendarRead", App.CALENDAR, "queryFestivals"),
    CALENDAR_CREATE("calendarWrite", App.CALENDAR, "createEvent"),
    CALENDAR_RENAME("calendarWrite", App.CALENDAR, "updateEvent"),
    CALENDAR_DELETE("calendarDelete", App.CALENDAR, "deleteEvent"),
    PHOTOS_ALBUMS("photosRead", App.GALLERY, "gallery_list_collection"),
    PHOTOS_SEARCH("photosRead", App.GALLERY, "gallery_search"),
    WEATHER_QUERY("weatherRead", App.WEATHER, "weather_get_city_weather"),
    WEATHER_ALERTS("weatherRead", App.WEATHER, "weather_get_city_alert"),
    EXPRESS_LIST("expressRead", App.ASSISTANT, "manageExpress"),
    EXPRESS_COMPANIES("expressRead", App.ASSISTANT, "manageExpress"),
    EXPRESS_DETAIL("expressRead", App.ASSISTANT, "manageExpress"),
    EXPRESS_ADD("expressWrite", App.ASSISTANT, "manageExpress"),
    EXPRESS_DELETE("expressDelete", App.ASSISTANT, "manageExpress");

    private enum App {
        NOTES("com.miui.notes", "com.miui.notes.action.appFunction.NoteAppFunction#"),
        CALENDAR("com.android.calendar", "com.miui.calendar.ai.tool.functions.CalendarToolFunctions#"),
        GALLERY("com.miui.gallery", "com.miui.gallery#GalleryAppFunctionService#"),
        WEATHER("com.miui.weather2", "com.miui.weather2#WeatherAppFunctionService#"),
        ASSISTANT("com.miui.personalassistant", "com.miui.personalassistant.ai.appfunction.PaAppFunctions#");

        final String packageName;
        final String prefix;

        App(String packageName, String prefix) {
            this.packageName = packageName;
            this.prefix = prefix;
        }
    }

    final String tool;
    final String group;
    final String packageName;
    final String functionId;
    final boolean write;

    PhoneApp(String group, App app, String function) {
        this.tool = "phone_" + name().toLowerCase(java.util.Locale.ROOT);
        this.group = group;
        this.packageName = app.packageName;
        this.functionId = app.prefix + function;
        this.write = Set.of("notesCreate", "calendarWrite", "calendarDelete", "expressWrite", "expressDelete").contains(group);
    }

    private static boolean identifier(JSONObject args, String key) {
        return args.opt(key) instanceof String value && value.matches("[a-zA-Z0-9._:-]{1,90}");
    }

    boolean validExpressArgs(JSONObject args) {
        return switch (this) {
            case EXPRESS_DETAIL -> {
                int count = (identifier(args, "expressId") ? 1 : 0) + (identifier(args, "trackingNumber") ? 1 : 0);
                yield count > 0 && args.length() == count;
            }
            case EXPRESS_ADD -> args.length() == 2 && identifier(args, "trackingNumber") && identifier(args, "companyCode");
            case EXPRESS_DELETE -> args.length() == 1 && identifier(args, "expressId");
            default -> true;
        };
    }

    static PhoneApp find(String tool) {
        for (PhoneApp app : values()) if (app.tool.equals(tool)) return app;
        throw new IllegalArgumentException("未知的手机应用操作");
    }
}
