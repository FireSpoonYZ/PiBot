package com.example.launcherprobe;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.LocalTime;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.format.DateTimeParseException;
import java.time.zone.ZoneOffsetTransition;
import java.time.zone.ZoneRules;
import java.util.Arrays;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** Wall-clock, anchored-interval, and Host-compiled cron recurrence; missing monthly dates are skipped. */
final class ScheduleRule {
    static final int MIN_INTERVAL_MINUTES = 1;
    static final int MAX_INTERVAL_MINUTES = 525_600;
    static final int MAX_TIMES = 24;
    static final int SEARCH_LIMIT_YEARS = 12;
    private static final long MAX_SAFE_INTEGER = 9007199254740991L;
    private static final int MAX_CRON_LENGTH = 256;

    static final class CronFields {
        final int[] minutes;
        final int[] hours;
        final int[] days;
        final int[] months;
        final int[] weekdays;
        final boolean anyDay;
        final boolean anyWeekday;

        private CronFields(int[] minutes, int[] hours, int[] days, int[] months, int[] weekdays,
                           boolean anyDay, boolean anyWeekday) {
            this.minutes = minutes;
            this.hours = hours;
            this.days = days;
            this.months = months;
            this.weekdays = weekdays;
            this.anyDay = anyDay;
            this.anyWeekday = anyWeekday;
        }

        static CronFields fromJson(JSONObject value) {
            if (value == null) throw new IllegalArgumentException("缺少有效的 cronFields");
            if (value.length() != 7
                    || !value.has("minutes") || !value.has("hours") || !value.has("days")
                    || !value.has("months") || !value.has("weekdays")
                    || !value.has("anyDay") || !value.has("anyWeekday")) {
                throw new IllegalArgumentException("cronFields 字段不完整或包含未知字段");
            }
            Object anyDayObj = value.opt("anyDay");
            Object anyWeekdayObj = value.opt("anyWeekday");
            if (!(anyDayObj instanceof Boolean) || !(anyWeekdayObj instanceof Boolean)) {
                throw new IllegalArgumentException("cronFields.anyDay 和 anyWeekday 必须是布尔值");
            }
            return new CronFields(
                    parseSortedUniqueIntArray(value, "minutes", 0, 59),
                    parseSortedUniqueIntArray(value, "hours", 0, 23),
                    parseSortedUniqueIntArray(value, "days", 1, 31),
                    parseSortedUniqueIntArray(value, "months", 1, 12),
                    parseSortedUniqueIntArray(value, "weekdays", 0, 6),
                    (Boolean) anyDayObj,
                    (Boolean) anyWeekdayObj);
        }

        private static int[] parseSortedUniqueIntArray(JSONObject value, String key, int min, int max) {
            Object raw = value.opt(key);
            if (!(raw instanceof JSONArray array) || array.length() == 0) {
                throw new IllegalArgumentException("cronFields." + key + " 必须是非空整数数组");
            }
            int[] out = new int[array.length()];
            int prev = min - 1;
            for (int i = 0; i < out.length; i++) {
                Object item = array.opt(i);
                if (!(item instanceof Number)) {
                    throw new IllegalArgumentException("cronFields." + key + " 元素必须是整数");
                }
                double d = ((Number) item).doubleValue();
                if (!Double.isFinite(d) || d != Math.floor(d) || d < min || d > max) {
                    throw new IllegalArgumentException("cronFields." + key + " 元素超出范围");
                }
                int v = (int) d;
                if (v <= prev) {
                    throw new IllegalArgumentException("cronFields." + key + " 必须严格升序且不重复");
                }
                out[i] = v;
                prev = v;
            }
            return out;
        }

        boolean matchesDay(LocalDate day) {
            if (Arrays.binarySearch(months, day.getMonthValue()) < 0) return false;
            if (anyDay && anyWeekday) return true;
            if (anyDay) return Arrays.binarySearch(weekdays, day.getDayOfWeek().getValue() % 7) >= 0;
            if (anyWeekday) return Arrays.binarySearch(days, day.getDayOfMonth()) >= 0;
            // 日期与星期均有限制时按标准 Cron OR 匹配。
            return Arrays.binarySearch(days, day.getDayOfMonth()) >= 0
                    || Arrays.binarySearch(weekdays, day.getDayOfWeek().getValue() % 7) >= 0;
        }

        JSONObject json() throws JSONException {
            return new JSONObject()
                    .put("minutes", toJsonArray(minutes))
                    .put("hours", toJsonArray(hours))
                    .put("days", toJsonArray(days))
                    .put("months", toJsonArray(months))
                    .put("weekdays", toJsonArray(weekdays))
                    .put("anyDay", anyDay)
                    .put("anyWeekday", anyWeekday);
        }

        private static JSONArray toJsonArray(int[] values) {
            JSONArray array = new JSONArray();
            for (int v : values) array.put(v);
            return array;
        }
    }

    final String repeat;
    final LocalTime time;
    final LocalTime[] times;
    final boolean multiTime;
    final int weekday;
    final int monthDay;
    final int[] weekdays;
    private final LocalDate onceDate;
    final Integer intervalMinutes;
    final Long intervalAnchorAt;
    final String cron;
    final CronFields cronFields;
    final String calendarFilter;

    ScheduleRule(String repeat, String time, int weekday, int monthDay) {
        this(repeat, new LocalTime[]{parseTime(time)}, false, new int[]{weekday}, monthDay, null);
    }

    private ScheduleRule(String repeat, LocalTime[] times, boolean multiTime, int[] weekdays,
                         int monthDay, LocalDate onceDate) {
        if (!isWallClockRepeat(repeat)) throw new IllegalArgumentException("请选择有效的重复方式");
        if (weekdays.length == 0 || weekdays.length > 7) throw new IllegalArgumentException("请至少选择一个执行日");
        weekdays = weekdays.clone();
        Arrays.sort(weekdays);
        for (int i = 0; i < weekdays.length; i++) {
            if (weekdays[i] < 1 || weekdays[i] > 7 || (i > 0 && weekdays[i] == weekdays[i - 1]))
                throw new IllegalArgumentException("执行日需为不重复的周一至周日");
        }
        if (times == null || times.length == 0 || times.length > MAX_TIMES)
            throw new IllegalArgumentException("请选择有效的执行时间");
        if (multiTime && "once".equals(repeat))
            throw new IllegalArgumentException("单次任务不支持 times，请使用 time");
        if (monthDay < 1 || monthDay > 31) throw new IllegalArgumentException("请选择 1 至 31 日");
        this.repeat = "weekly".equals(repeat) && weekdays.length == 7 ? "daily" : repeat;
        this.weekdays = weekdays;
        this.times = times;
        this.time = times[0];
        this.multiTime = multiTime;
        this.weekday = weekdays[0];
        this.monthDay = monthDay;
        this.onceDate = onceDate;
        this.intervalMinutes = null;
        this.intervalAnchorAt = null;
        this.cron = null;
        this.cronFields = null;
        this.calendarFilter = null;
    }

    private ScheduleRule(int intervalMinutes, Long intervalAnchorAt) {
        if (intervalMinutes < MIN_INTERVAL_MINUTES || intervalMinutes > MAX_INTERVAL_MINUTES) {
            throw new IllegalArgumentException("intervalMinutes 必须是 1..525600 的正整数");
        }
        this.repeat = "interval";
        this.time = null;
        this.times = null;
        this.multiTime = false;
        this.weekday = 1;
        this.monthDay = 1;
        this.weekdays = new int[]{1};
        this.onceDate = null;
        this.intervalMinutes = intervalMinutes;
        this.intervalAnchorAt = intervalAnchorAt;
        this.cron = null;
        this.cronFields = null;
        this.calendarFilter = null;
    }

    private ScheduleRule(String cron, CronFields cronFields, String calendarFilter) {
        this.repeat = "cron";
        this.time = null;
        this.times = null;
        this.multiTime = false;
        this.weekday = 1;
        this.monthDay = 1;
        this.weekdays = new int[]{1};
        this.onceDate = null;
        this.intervalMinutes = null;
        this.intervalAnchorAt = null;
        this.cron = cron;
        this.cronFields = cronFields;
        this.calendarFilter = calendarFilter;
    }

    static ScheduleRule fromJson(JSONObject value) {
        if (value == null) throw new IllegalArgumentException("规则不能为空");
        String repeat = text(value, "repeat");
        if ("interval".equals(repeat)) {
            rejectPresent(value, "interval 任务不支持 ",
                    "time", "times", "date", "weekday", "weekdays", "monthDay", "cron", "cronFields", "calendarFilter");
            int minutes = boundedInt(value, "intervalMinutes", MIN_INTERVAL_MINUTES, MAX_INTERVAL_MINUTES,
                    "intervalMinutes 必须是 1..525600 的正整数");
            Long anchor = value.has("intervalAnchorAt")
                    ? nonNegativeSafeLong(value, "intervalAnchorAt", "intervalAnchorAt 必须是非负整数")
                    : null;
            return new ScheduleRule(minutes, anchor);
        }
        if ("cron".equals(repeat)) {
            rejectPresent(value, "cron 任务不支持 ",
                    "time", "times", "date", "weekday", "weekdays", "monthDay", "intervalMinutes", "intervalAnchorAt");
            String cron = parseCronExpression(value);
            Object rawFields = value.opt("cronFields");
            if (!(rawFields instanceof JSONObject fieldsObj)) {
                throw new IllegalArgumentException("缺少有效的 cronFields");
            }
            CronFields parsedFields = CronFields.fromJson(fieldsObj);
            String filter = "all";
            if (value.has("calendarFilter")) {
                Object rawFilter = value.opt("calendarFilter");
                if (!(rawFilter instanceof String)
                        || !("all".equals(rawFilter) || "statutoryWorkday".equals(rawFilter)
                        || "statutoryHoliday".equals(rawFilter))) {
                    throw new IllegalArgumentException("calendarFilter 必须是 all、statutoryWorkday 或 statutoryHoliday");
                }
                filter = (String) rawFilter;
            }
            return new ScheduleRule(cron, parsedFields, filter);
        }
        if (!isWallClockRepeat(repeat)) throw new IllegalArgumentException("请选择有效的重复方式");
        rejectPresent(value, repeat + " 任务不支持 ",
                "intervalMinutes", "intervalAnchorAt", "cron", "cronFields", "calendarFilter");

        boolean hasTime = value.has("time");
        boolean hasTimes = value.has("times");
        if (hasTime && hasTimes) {
            throw new IllegalArgumentException("time 和 times 互斥，只能指定其一");
        }
        if ("once".equals(repeat) && hasTimes) {
            throw new IllegalArgumentException("单次任务不支持 times，请使用 time");
        }
        if (!hasTime && !hasTimes) {
            throw new IllegalArgumentException("请选择有效的执行时间");
        }
        LocalTime[] parsedTimes;
        boolean isMultiTime;
        if (hasTimes) {
            parsedTimes = parseTimesArray(value.opt("times"));
            isMultiTime = true;
        } else {
            parsedTimes = new LocalTime[]{parseTime(text(value, "time"))};
            isMultiTime = false;
        }

        int[] days = {1};
        if ("weekly".equals(repeat)) {
            if (value.has("weekdays")) {
                Object raw = value.opt("weekdays");
                if (!(raw instanceof JSONArray)) throw new IllegalArgumentException("weekdays 必须是数组");
                JSONArray array = (JSONArray) raw;
                if (array.length() == 0 || array.length() > 7) throw new IllegalArgumentException("请至少选择一个执行日，最多七个");
                days = new int[array.length()];
                for (int i = 0; i < days.length; i++) {
                    Object day = array.opt(i);
                    if (!(day instanceof Number) || !isExactInt((Number) day))
                        throw new IllegalArgumentException("执行日必须是整数");
                    days[i] = ((Number) day).intValue();
                }
            } else days = new int[]{integer(value, "weekday")};
        }
        LocalDate onceDate = null;
        if (value.has("date")) {
            if (!"once".equals(repeat)) throw new IllegalArgumentException("只有单次任务可以指定执行日期");
            String date = text(value, "date");
            if (!date.matches("[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}")) {
                throw new IllegalArgumentException("执行日期必须是有效的 YYYY-MM-DD");
            }
            try {
                onceDate = LocalDate.parse(date);
            } catch (DateTimeParseException failure) {
                throw new IllegalArgumentException("执行日期必须是有效的 YYYY-MM-DD", failure);
            }
        }
        return new ScheduleRule(repeat, parsedTimes, isMultiTime, days,
                "monthly".equals(repeat) ? integer(value, "monthDay") : 1, onceDate);
    }

    boolean isStatutory() {
        return "statutoryWorkday".equals(repeat) || "statutoryHoliday".equals(repeat)
                || ("cron".equals(repeat) && ("statutoryWorkday".equals(calendarFilter)
                || "statutoryHoliday".equals(calendarFilter)));
    }

    boolean isStatutoryWorkday() {
        return "statutoryWorkday".equals(repeat)
                || ("cron".equals(repeat) && "statutoryWorkday".equals(calendarFilter));
    }

    JSONArray timesJson() {
        JSONArray array = new JSONArray();
        if (times != null) {
            for (LocalTime t : times) array.put(t.toString());
        }
        return array;
    }

    long nextAfter(long after, ZoneId zone) {
        return nextAfter(after, zone, ScheduleCalendar.EMPTY);
    }

    long nextAfter(long after, ZoneId zone, ScheduleCalendar calendar) {
        if ("interval".equals(repeat)) {
            return nextIntervalAfter(after);
        }
        if ("cron".equals(repeat)) {
            return nextCronAfter(after, zone, calendar);
        }
        if (onceDate != null) {
            long candidate = onceDate.atTime(time).atZone(zone).toInstant().toEpochMilli();
            if (candidate <= after) throw new IllegalArgumentException("单次任务的执行时间已过，请选择将来的日期和时间");
            return candidate;
        }
        LocalDate startDay = Instant.ofEpochMilli(after).atZone(zone).toLocalDate();
        LocalDate maxDay = startDay.plusYears(SEARCH_LIMIT_YEARS);
        for (LocalDate day = startDay; !day.isAfter(maxDay); day = day.plusDays(1)) {
            if (!matchesWallDay(day, zone, calendar)) continue;
            long best = Long.MAX_VALUE;
            // java.time shifts DST gaps forward and chooses the first offset in an overlap;
            // scanning all times on a day picks the earliest real instant strictly > after.
            for (LocalTime t : times) {
                long candidate = day.atTime(t).atZone(zone).toInstant().toEpochMilli();
                if (candidate > after && candidate < best) best = candidate;
            }
            if (best != Long.MAX_VALUE) return best;
        }
        throw new IllegalArgumentException("未来 12 年内没有符合条件的执行时间");
    }

    private long nextIntervalAfter(long after) {
        long periodMs = (long) intervalMinutes * 60_000L;
        long anchor = intervalAnchorAt != null ? intervalAnchorAt : after;
        long k = after < anchor ? 1L : ((after - anchor) / periodMs) + 1L;
        try {
            long next = Math.addExact(anchor, Math.multiplyExact(k, periodMs));
            if (next > MAX_SAFE_INTEGER) {
                throw new IllegalArgumentException("下一次执行时间超出范围");
            }
            return next;
        } catch (ArithmeticException overflow) {
            throw new IllegalArgumentException("下一次执行时间超出范围", overflow);
        }
    }

    private long nextCronAfter(long after, ZoneId zone, ScheduleCalendar calendar) {
        ZoneRules rules = zone.getRules();
        LocalDate startDay = Instant.ofEpochMilli(after).atZone(zone).toLocalDate();
        LocalDate maxDay = startDay.plusYears(SEARCH_LIMIT_YEARS);
        LocalDate day = startDay;
        while (!day.isAfter(maxDay)) {
            int month = day.getMonthValue();
            int mIdx = Arrays.binarySearch(cronFields.months, month);
            if (mIdx < 0) {
                int ins = -mIdx - 1;
                if (ins < cronFields.months.length) {
                    day = LocalDate.of(day.getYear(), cronFields.months[ins], 1);
                } else {
                    day = LocalDate.of(day.getYear() + 1, cronFields.months[0], 1);
                }
                continue;
            }
            if (!cronFields.matchesDay(day) || !matchesCalendarFilter(day, zone, calendar)) {
                day = day.plusDays(1);
                continue;
            }
            // 无 DST 切换的常规日期直接用固定偏移二分定位，避免密集 cron 遍历 1440 次时区转换。
            ZoneOffset constantOffset = constantDayOffset(day, rules);
            if (constantOffset != null) {
                long midnightMs = day.atStartOfDay().toInstant(constantOffset).toEpochMilli();
                long dayEndMs = midnightMs + 86_400_000L;
                long candidate = firstCronOnConstantDay(midnightMs, dayEndMs, after);
                if (candidate != Long.MAX_VALUE) return candidate;
            } else {
                long best = Long.MAX_VALUE;
                for (int h : cronFields.hours) {
                    for (int m : cronFields.minutes) {
                        long candidate = day.atTime(h, m).atZone(zone).toInstant().toEpochMilli();
                        if (candidate > after && candidate < best) best = candidate;
                    }
                }
                if (best != Long.MAX_VALUE) return best;
            }
            day = day.plusDays(1);
        }
        throw new IllegalArgumentException("未来 12 年内没有符合条件的执行时间");
    }

    private long firstCronOnConstantDay(long midnightMs, long dayEndMs, long after) {
        if (after >= dayEndMs - 60_000L) return Long.MAX_VALUE;
        int h;
        int m;
        if (after < midnightMs) {
            h = cronFields.hours[0];
            m = cronFields.minutes[0];
        } else {
            long needMinuteOfDay = (after - midnightMs) / 60_000L + 1L;
            int needHour = (int) (needMinuteOfDay / 60L);
            int needMin = (int) (needMinuteOfDay % 60L);
            int hIdx = Arrays.binarySearch(cronFields.hours, needHour);
            if (hIdx >= 0) {
                int mIdx = Arrays.binarySearch(cronFields.minutes, needMin);
                if (mIdx < 0) mIdx = -mIdx - 1;
                if (mIdx < cronFields.minutes.length) {
                    h = cronFields.hours[hIdx];
                    m = cronFields.minutes[mIdx];
                } else if (hIdx + 1 < cronFields.hours.length) {
                    h = cronFields.hours[hIdx + 1];
                    m = cronFields.minutes[0];
                } else {
                    return Long.MAX_VALUE;
                }
            } else {
                int nextHIdx = -hIdx - 1;
                if (nextHIdx < cronFields.hours.length) {
                    h = cronFields.hours[nextHIdx];
                    m = cronFields.minutes[0];
                } else {
                    return Long.MAX_VALUE;
                }
            }
        }
        return midnightMs + (h * 60L + m) * 60_000L;
    }

    private static ZoneOffset constantDayOffset(LocalDate day, ZoneRules rules) {
        LocalDateTime startLdt = day.atStartOfDay();
        List<ZoneOffset> valid = rules.getValidOffsets(startLdt);
        if (valid.size() != 1) return null;
        ZoneOffset offset = valid.get(0);
        if (rules.isFixedOffset()) return offset;
        Instant startInstant = startLdt.toInstant(offset);
        ZoneOffsetTransition next = rules.nextTransition(startInstant.minusNanos(1));
        if (next != null && !next.getInstant().isAfter(startInstant.plusSeconds(28L * 3600L))) {
            return null;
        }
        return offset;
    }

    private boolean matchesWallDay(LocalDate day, ZoneId zone, ScheduleCalendar calendar) {
        if ("weekly".equals(repeat) && Arrays.binarySearch(weekdays, day.getDayOfWeek().getValue()) < 0) return false;
        if ("monthly".equals(repeat) && day.getDayOfMonth() != monthDay) return false;
        if (isStatutory() && calendar.isWorkday(day, zone) != isStatutoryWorkday()) return false;
        return true;
    }

    private boolean matchesCalendarFilter(LocalDate day, ZoneId zone, ScheduleCalendar calendar) {
        if ("all".equals(calendarFilter)) return true;
        return calendar.isWorkday(day, zone) == "statutoryWorkday".equals(calendarFilter);
    }

    JSONObject json() throws JSONException {
        if ("interval".equals(repeat)) {
            JSONObject value = new JSONObject().put("repeat", repeat).put("intervalMinutes", intervalMinutes);
            if (intervalAnchorAt != null) value.put("intervalAnchorAt", intervalAnchorAt);
            return value;
        }
        if ("cron".equals(repeat)) {
            JSONObject value = new JSONObject().put("repeat", repeat)
                    .put("cron", cron)
                    .put("cronFields", cronFields.json());
            if (calendarFilter != null) value.put("calendarFilter", calendarFilter);
            return value;
        }
        JSONObject value = new JSONObject().put("repeat", repeat)
                .put("weekday", weekday).put("monthDay", monthDay);
        if (multiTime) {
            value.put("times", timesJson());
        } else {
            value.put("time", time.toString());
        }
        if ("weekly".equals(repeat)) {
            JSONArray days = new JSONArray();
            for (int day : weekdays) days.put(day);
            value.put("weekdays", days);
        }
        if (onceDate != null) value.put("date", onceDate.toString());
        return value;
    }

    private static boolean isWallClockRepeat(String repeat) {
        return "once".equals(repeat) || "daily".equals(repeat) || "weekly".equals(repeat) || "monthly".equals(repeat)
                || "statutoryWorkday".equals(repeat) || "statutoryHoliday".equals(repeat);
    }

    private static void rejectPresent(JSONObject value, String prefix, String... forbiddenKeys) {
        for (String key : forbiddenKeys) {
            if (value.has(key)) throw new IllegalArgumentException(prefix + key);
        }
    }

    private static LocalTime parseTime(String time) {
        if (time == null || !time.matches("(?:[01][0-9]|2[0-3]):[0-5][0-9]"))
            throw new IllegalArgumentException("请选择有效的执行时间");
        return LocalTime.parse(time);
    }

    private static LocalTime[] parseTimesArray(Object raw) {
        if (!(raw instanceof JSONArray array) || array.length() == 0 || array.length() > MAX_TIMES) {
            throw new IllegalArgumentException("times 必须是 1..24 个时间点的数组");
        }
        LocalTime[] parsed = new LocalTime[array.length()];
        Set<String> seen = new HashSet<>();
        for (int i = 0; i < array.length(); i++) {
            Object item = array.opt(i);
            if (!(item instanceof String text)) {
                throw new IllegalArgumentException("times 元素必须是 HH:mm 文本");
            }
            LocalTime t = parseTime(text);
            if (!seen.add(text)) {
                throw new IllegalArgumentException("times 中不能包含重复的时间点");
            }
            parsed[i] = t;
        }
        Arrays.sort(parsed);
        return parsed;
    }

    private static String parseCronExpression(JSONObject value) {
        String raw = text(value, "cron");
        if (raw.length() > MAX_CRON_LENGTH || !raw.matches("[ \\tA-Za-z0-9*,/-]+")) {
            throw new IllegalArgumentException("cron 表达式无效");
        }
        String trimmed = raw.trim();
        String[] parts = trimmed.split("\\s+");
        if (parts.length != 5) {
            throw new IllegalArgumentException("cron 必须是五段表达式");
        }
        return trimmed;
    }

    private static boolean isExactInt(Number n) {
        double d = n.doubleValue();
        return Double.isFinite(d) && d == Math.floor(d) && d >= Integer.MIN_VALUE && d <= Integer.MAX_VALUE;
    }

    private static int boundedInt(JSONObject value, String key, int min, int max, String errorMessage) {
        Object raw = value.opt(key);
        if (!(raw instanceof Number number) || !isExactInt(number)) {
            throw new IllegalArgumentException(errorMessage);
        }
        int parsed = number.intValue();
        if (parsed < min || parsed > max) {
            throw new IllegalArgumentException(errorMessage);
        }
        return parsed;
    }

    private static long nonNegativeSafeLong(JSONObject value, String key, String errorMessage) {
        Object raw = value.opt(key);
        if (!(raw instanceof Number number)) {
            throw new IllegalArgumentException(errorMessage);
        }
        double d = number.doubleValue();
        if (!Double.isFinite(d) || d != Math.floor(d) || d < 0 || d > MAX_SAFE_INTEGER) {
            throw new IllegalArgumentException(errorMessage);
        }
        return number.longValue();
    }

    static String text(JSONObject value, String key) {
        Object raw = value.opt(key);
        if (!(raw instanceof String)) throw new IllegalArgumentException(key + " 必须是文本");
        return (String) raw;
    }

    static boolean bool(JSONObject value, String key, boolean fallback) {
        if (!value.has(key)) return fallback;
        Object raw = value.opt(key);
        if (!(raw instanceof Boolean)) throw new IllegalArgumentException(key + " 必须是布尔值");
        return (Boolean) raw;
    }

    static int integer(JSONObject value, String key) {
        Object raw = value.opt(key);
        if (!(raw instanceof Number number) || !isExactInt(number))
            throw new IllegalArgumentException(key + " 必须是整数");
        return number.intValue();
    }
}
