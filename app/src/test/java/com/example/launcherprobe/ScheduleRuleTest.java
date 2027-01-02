package com.example.launcherprobe;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.assertFalse;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.RuntimeEnvironment;
import org.robolectric.annotation.Config;

import java.time.Instant;
import java.time.ZoneId;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class ScheduleRuleTest {
    private static final ZoneId UTC = ZoneId.of("UTC");
    private static long at(String value) { return Instant.parse(value).toEpochMilli(); }

    @Test public void dailyUsesTheNextStrictlyFutureLocalTime() {
        ScheduleRule rule = new ScheduleRule("daily", "08:00", 1, 1);
        assertEquals(at("2026-09-15T08:00:00Z"), rule.nextAfter(at("2026-09-15T07:59:59Z"), UTC));
        assertEquals(at("2026-09-16T08:00:00Z"), rule.nextAfter(at("2026-09-15T08:00:00Z"), UTC));
        assertEquals(at("2026-09-16T00:00:00Z"), rule.nextAfter(at("2026-09-15T00:00:00Z"), ZoneId.of("Asia/Shanghai")));
    }

    @Test public void weeklyHandlesWeekAndYearBoundaries() {
        ScheduleRule friday = new ScheduleRule("weekly", "18:00", 5, 1);
        assertEquals(at("2026-09-18T18:00:00Z"), friday.nextAfter(at("2026-09-15T09:00:00Z"), UTC));
        assertEquals(at("2026-09-25T18:00:00Z"), friday.nextAfter(at("2026-09-18T18:00:00Z"), UTC));
        ScheduleRule monday = new ScheduleRule("weekly", "00:00", 1, 1);
        assertEquals(at("2027-01-04T00:00:00Z"), monday.nextAfter(at("2026-12-31T23:59:59Z"), UTC));
    }

    @Test public void monthlySkipsMissingDatesAndHonorsLeapYears() {
        ScheduleRule last31 = new ScheduleRule("monthly", "20:00", 1, 31);
        assertEquals(at("2026-05-31T20:00:00Z"), last31.nextAfter(at("2026-04-01T00:00:00Z"), UTC));
        assertEquals(at("2027-01-31T20:00:00Z"), last31.nextAfter(at("2026-12-31T20:00:00Z"), UTC));
        ScheduleRule day29 = new ScheduleRule("monthly", "08:00", 1, 29);
        assertEquals(at("2027-03-29T08:00:00Z"), day29.nextAfter(at("2027-02-01T00:00:00Z"), UTC));
        assertEquals(at("2028-02-29T08:00:00Z"), day29.nextAfter(at("2028-02-01T00:00:00Z"), UTC));
    }

    @Test public void dstGapsShiftForwardAndOverlapsDoNotRunTwice() {
        ZoneId zone = ZoneId.of("America/New_York");
        ScheduleRule gap = new ScheduleRule("daily", "02:30", 1, 1);
        assertEquals(at("2026-03-08T07:30:00Z"), gap.nextAfter(at("2026-03-08T05:00:00Z"), zone));
        ScheduleRule overlap = new ScheduleRule("daily", "01:30", 1, 1);
        assertEquals(at("2026-11-01T05:30:00Z"), overlap.nextAfter(at("2026-11-01T04:00:00Z"), zone));
        assertEquals(at("2026-11-02T06:30:00Z"), overlap.nextAfter(at("2026-11-01T05:30:00Z"), zone));
    }

    @Test public void oneTimeAndMultiDayRulesHandleMidnightNextWeekAndLegacyWeekly() throws Exception {
        JSONObject legacy = new JSONObject().put("repeat", "once").put("time", "00:00")
                .put("runAt", at("2026-12-31T00:00:00Z"));
        ScheduleRule once = ScheduleRule.fromJson(legacy);
        assertFalse(once.json().has("runAt"));
        assertEquals(at("2026-09-16T00:00:00Z"), once.nextAfter(at("2026-09-15T23:59:59Z"), UTC));
        assertEquals(at("2026-09-17T00:00:00Z"), once.nextAfter(at("2026-09-16T00:00:00Z"), UTC));
        legacy.put("runAt", at("2026-01-01T00:00:00Z"));
        assertEquals(at("2026-09-16T00:00:00Z"),
                ScheduleRule.fromJson(legacy).nextAfter(at("2026-09-15T23:59:59Z"), UTC));
        JSONObject input = new JSONObject().put("repeat", "weekly").put("time", "08:00").put("weekday", 7)
                .put("runAt", at("2026-12-31T00:00:00Z"));
        assertEquals(7, ScheduleRule.fromJson(input).weekday);
        input.put("weekdays", new JSONArray().put(5).put(1).put(3));
        ScheduleRule multi = ScheduleRule.fromJson(input);
        assertEquals("[1,3,5]", multi.json().getJSONArray("weekdays").toString());
        assertEquals(at("2026-09-16T08:00:00Z"), multi.nextAfter(at("2026-09-15T20:00:00Z"), UTC));
        assertEquals(at("2026-09-21T08:00:00Z"), multi.nextAfter(at("2026-09-18T08:00:00Z"), UTC));
        input.put("weekdays", new JSONArray().put(1).put(2).put(3).put(4).put(5).put(6).put(7));
        assertEquals("daily", ScheduleRule.fromJson(input).repeat);
        for (JSONArray invalid : new JSONArray[]{new JSONArray(), new JSONArray().put(1).put(1),
                new JSONArray().put(0), new JSONArray().put(8), new JSONArray().put(2.5), new JSONArray().put("1")}) {
            input.put("weekdays", invalid);
            assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(input));
        }
        input.put("weekdays", "bad");
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(input));
    }

    @Test public void datedOneTimeRuleKeepsTheRequestedLocalDateAndRejectsExpiredDates() throws Exception {
        ZoneId shanghai = ZoneId.of("Asia/Shanghai");
        JSONObject input = new JSONObject().put("repeat", "once").put("time", "20:00").put("date", "2028-02-29");
        ScheduleRule rule = ScheduleRule.fromJson(input);
        long due = at("2028-02-29T12:00:00Z");
        assertEquals("2028-02-29", rule.json().getString("date"));
        assertEquals(due, rule.nextAfter(at("2026-12-31T00:00:00Z"), shanghai));
        assertThrows(IllegalArgumentException.class, () -> rule.nextAfter(due, shanghai));
        input.put("date", "2027-02-29");
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(input));
        input.put("repeat", "daily").put("date", "2028-02-29");
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(input));
    }

    @Test public void chinaRulesIncludeMakeupShiftsAndAllDaysOffWithoutChangingFixedWeekly() throws Exception {
        ScheduleCalendar calendar = ScheduleCalendar.load(RuntimeEnvironment.getApplication());
        ZoneId china = ZoneId.of("Asia/Shanghai");
        ScheduleRule work = new ScheduleRule("statutoryWorkday", "08:00", 1, 1);
        ScheduleRule off = new ScheduleRule("statutoryHoliday", "08:00", 1, 1);
        assertEquals(at("2026-02-14T00:00:00Z"), work.nextAfter(at("2026-02-13T23:59:59Z"), china, calendar));
        assertEquals(at("2026-02-24T00:00:00Z"), work.nextAfter(at("2026-02-14T00:00:00Z"), china, calendar));
        assertEquals(at("2026-02-15T00:00:00Z"), off.nextAfter(at("2026-02-13T23:59:59Z"), china, calendar));
        assertEquals(at("2026-02-28T00:00:00Z"), work.nextAfter(at("2026-02-27T00:00:00Z"), china, calendar));
        assertEquals(at("2026-09-20T00:00:00Z"), work.nextAfter(at("2026-09-19T00:00:00Z"), china, calendar));
        assertEquals(at("2026-09-26T00:00:00Z"), off.nextAfter(at("2026-09-25T00:00:00Z"), china, calendar));
        assertEquals(at("2026-10-08T00:00:00Z"), work.nextAfter(at("2026-10-01T00:00:00Z"), china, calendar));
        assertEquals(at("2026-10-10T00:00:00Z"), work.nextAfter(at("2026-10-09T00:00:00Z"), china, calendar));
        assertEquals(at("2026-10-11T00:00:00Z"), off.nextAfter(at("2026-10-09T00:00:00Z"), china, calendar));
        // 2027 holidays and make-up workdays (国办发明电〔2026〕10号).
        assertEquals(at("2027-01-04T00:00:00Z"), work.nextAfter(at("2026-12-31T00:00:00Z"), china, calendar));
        assertEquals(at("2027-01-01T00:00:00Z"), off.nextAfter(at("2026-12-31T00:00:00Z"), china, calendar));
        assertEquals(at("2027-01-31T00:00:00Z"), work.nextAfter(at("2027-01-30T00:00:00Z"), china, calendar));
        assertEquals(at("2027-02-14T00:00:00Z"), work.nextAfter(at("2027-02-04T00:00:00Z"), china, calendar));
        assertEquals(at("2027-02-05T00:00:00Z"), off.nextAfter(at("2027-02-04T00:00:00Z"), china, calendar));
        assertEquals(at("2027-04-06T00:00:00Z"), work.nextAfter(at("2027-04-02T00:00:00Z"), china, calendar));
        assertEquals(at("2027-05-06T00:00:00Z"), work.nextAfter(at("2027-04-30T00:00:00Z"), china, calendar));
        assertEquals(at("2027-05-08T00:00:00Z"), work.nextAfter(at("2027-05-07T00:00:00Z"), china, calendar));
        assertEquals(at("2027-06-10T00:00:00Z"), work.nextAfter(at("2027-06-08T00:00:00Z"), china, calendar));
        assertEquals(at("2027-06-09T00:00:00Z"), off.nextAfter(at("2027-06-08T00:00:00Z"), china, calendar));
        assertEquals(at("2027-09-16T00:00:00Z"), work.nextAfter(at("2027-09-14T00:00:00Z"), china, calendar));
        assertEquals(at("2027-09-15T00:00:00Z"), off.nextAfter(at("2027-09-14T00:00:00Z"), china, calendar));
        assertEquals(at("2027-09-26T00:00:00Z"), work.nextAfter(at("2027-09-25T00:00:00Z"), china, calendar));
        assertEquals(at("2027-10-08T00:00:00Z"), work.nextAfter(at("2027-09-30T00:00:00Z"), china, calendar));
        assertEquals(at("2027-10-09T00:00:00Z"), work.nextAfter(at("2027-10-08T00:00:00Z"), china, calendar));
        assertEquals(at("2027-10-10T00:00:00Z"), off.nextAfter(at("2027-10-08T00:00:00Z"), china, calendar));
        ScheduleRule fixed = ScheduleRule.fromJson(new JSONObject().put("repeat", "weekly").put("time", "08:00")
                .put("weekdays", new JSONArray("[1,2,3,4,5]")));
        assertEquals(at("2026-10-02T00:00:00Z"), fixed.nextAfter(at("2026-10-01T00:00:00Z"), china, calendar));
        assertFalse(work.json().has("weekdays"));
        assertEquals("statutoryWorkday", ScheduleRule.fromJson(work.json()).repeat);
    }

    @Test public void calendarFallbackIsExplicitForUnknownYearsUnavailableDataAndNonMainlandZones() throws Exception {
        ScheduleCalendar calendar = ScheduleCalendar.load(RuntimeEnvironment.getApplication());
        ScheduleRule work = new ScheduleRule("statutoryWorkday", "08:00", 1, 1);
        ScheduleRule off = new ScheduleRule("statutoryHoliday", "08:00", 1, 1);
        ZoneId china = ZoneId.of("Asia/Shanghai");
        long coveredAfter = at("2026-12-31T00:00:00Z");
        long coveredNext = work.nextAfter(coveredAfter, china, calendar);
        assertEquals(at("2027-01-04T00:00:00Z"), coveredNext);
        JSONObject info = new JSONObject();
        calendar.describe(info, work, coveredAfter, coveredNext, china);
        assertTrue(info.getString("calendarCoverage").contains("2026"));
        assertTrue(info.getString("calendarCoverage").contains("2027"));
        assertFalse(info.has("calendarNotice"));
        assertFalse(info.has("calendarFallback"));
        long after = at("2027-12-31T00:00:00Z");
        long next = work.nextAfter(after, china, calendar);
        assertEquals(at("2028-01-03T00:00:00Z"), next);
        info = new JSONObject();
        calendar.describe(info, work, after, next, china);
        assertTrue(info.getString("calendarCoverage").contains("2026"));
        assertTrue(info.getString("calendarCoverage").contains("2027"));
        assertTrue(info.getString("calendarNotice").contains("2028"));
        assertEquals("暂按周一至周五执行", info.getString("calendarFallback"));
        assertEquals(at("2028-01-01T00:00:00Z"), off.nextAfter(after, china, calendar));
        assertEquals(at("2026-10-02T00:00:00Z"), work.nextAfter(at("2026-10-01T00:00:00Z"), china, ScheduleCalendar.EMPTY));
        info = new JSONObject();
        ScheduleCalendar.EMPTY.describe(info, work, after, next, china);
        assertTrue(info.has("calendarNotice"));
        assertFalse(info.has("calendarCoverage"));
        for (String id : new String[]{"Asia/Singapore", "Asia/Hong_Kong", "Asia/Macau", "Asia/Taipei", "UTC", "America/New_York"}) {
            ZoneId zone = ZoneId.of(id);
            long start = java.time.LocalDate.of(2026, 10, 1).atTime(8, 0).atZone(zone).toInstant().toEpochMilli();
            assertEquals(java.time.LocalDate.of(2026, 10, 2).atTime(8, 0).atZone(zone).toInstant().toEpochMilli(),
                    work.nextAfter(start, zone, calendar));
            info = new JSONObject();
            calendar.describe(info, work, start, work.nextAfter(start, zone, calendar), zone);
            assertEquals(ScheduleCalendar.UNSUPPORTED, info.getString("calendarNotice"));
            assertFalse(info.has("calendarCoverage"));
        }
        for (String id : new String[]{"Asia/Shanghai", "Asia/Urumqi", "Asia/Chongqing", "Asia/Harbin", "Asia/Kashgar", "PRC"}) {
            ZoneId zone = ZoneId.of(id);
            assertTrue(calendar.isWorkday(java.time.LocalDate.of(2026, 9, 20), zone));
            assertFalse(calendar.isWorkday(java.time.LocalDate.of(2026, 10, 2), zone));
        }
    }

    @Test public void snapshotBoundaryRejectsInvalidDatesEmptyCoverageAndConflictsAndRetainsAdjacentDates() throws Exception {
        JSONObject day = new JSONObject().put("date", "2026-12-31").put("isOffDay", true);
        JSONObject annual = new JSONObject().put("year", 2026).put("papers", new JSONArray().put("https://www.gov.cn/notice"))
                .put("days", new JSONArray().put(day));
        JSONObject data = new JSONObject().put("sourceCommit", "dcecbce230a57639cc8967ec9e2465e744880fd8")
                .put("years", new JSONArray().put(annual));
        assertFalse(ScheduleCalendar.parse(data).isWorkday(java.time.LocalDate.of(2026, 12, 31), ZoneId.of("Asia/Shanghai")));
        annual.put("year", 2027); // Next year's announcement can adjust the preceding December.
        assertFalse(ScheduleCalendar.parse(data).isWorkday(java.time.LocalDate.of(2026, 12, 31), ZoneId.of("Asia/Shanghai")));
        JSONObject info = new JSONObject();
        ScheduleRule work = new ScheduleRule("statutoryWorkday", "08:00", 1, 1);
        ScheduleCalendar.parse(data).describe(info, work, at("2026-12-30T00:00:00Z"), at("2027-01-01T00:00:00Z"), ZoneId.of("Asia/Shanghai"));
        assertTrue(info.getString("calendarNotice").contains("2026"));
        data.getJSONArray("years").put(new JSONObject().put("year", 2026)
                .put("papers", new JSONArray().put("https://www.gov.cn/notice"))
                .put("days", new JSONArray().put(new JSONObject().put("date", "2026-01-01").put("isOffDay", true))));
        assertFalse(ScheduleCalendar.parse(data).isWorkday(java.time.LocalDate.of(2026, 12, 31), ZoneId.of("Asia/Shanghai")));
        day.put("date", "2026-02-30");
        assertThrows(Exception.class, () -> ScheduleCalendar.parse(data));
        day.put("date", "2026-12-31").put("isOffDay", "true");
        assertThrows(Exception.class, () -> ScheduleCalendar.parse(data));
        day.put("isOffDay", true);
        annual.getJSONArray("days").put(new JSONObject(day.toString()).put("isOffDay", false));
        assertThrows(Exception.class, () -> ScheduleCalendar.parse(data));
        annual.put("days", new JSONArray());
        assertThrows(Exception.class, () -> ScheduleCalendar.parse(data));
        annual.put("days", new JSONArray().put(day)).put("papers", new JSONArray());
        assertThrows(Exception.class, () -> ScheduleCalendar.parse(data));
    }

    @Test public void rejectsUnsupportedOrMalformedRules() {
        for (String repeat : new String[] {"workday", "weekend", "", "DAILY"})
            assertThrows(IllegalArgumentException.class, () -> new ScheduleRule(repeat, "08:00", 1, 1));
        for (String time : new String[] {"24:00", "8:00", "12:60", "12:00:00", "", "-1:00"})
            assertThrows(IllegalArgumentException.class, () -> new ScheduleRule("daily", time, 1, 1));
        assertThrows(IllegalArgumentException.class, () -> new ScheduleRule("weekly", "08:00", 0, 1));
        assertThrows(IllegalArgumentException.class, () -> new ScheduleRule("monthly", "08:00", 1, 32));
    }

    private static JSONArray intRange(int from, int toInclusive) {
        JSONArray array = new JSONArray();
        for (int i = from; i <= toInclusive; i++) array.put(i);
        return array;
    }

    private static JSONObject cronFields(JSONArray minutes, JSONArray hours, JSONArray days,
                                         JSONArray months, JSONArray weekdays,
                                         boolean anyDay, boolean anyWeekday) throws Exception {
        return new JSONObject()
                .put("minutes", minutes)
                .put("hours", hours)
                .put("days", days)
                .put("months", months)
                .put("weekdays", weekdays)
                .put("anyDay", anyDay)
                .put("anyWeekday", anyWeekday);
    }

    @Test public void multiTimesSupportsWallClockRepeatsPicksEarliestDstInstantAndRejectsConflicts() throws Exception {
        JSONObject daily = new JSONObject().put("repeat", "daily")
                .put("times", new JSONArray().put("18:00").put("08:30").put("12:00"));
        ScheduleRule dailyRule = ScheduleRule.fromJson(daily);
        assertEquals("[\"08:30\",\"12:00\",\"18:00\"]", dailyRule.json().getJSONArray("times").toString());
        assertFalse(dailyRule.json().has("time"));
        assertEquals(at("2026-09-15T08:30:00Z"), dailyRule.nextAfter(at("2026-09-15T08:00:00Z"), UTC));
        assertEquals(at("2026-09-15T12:00:00Z"), dailyRule.nextAfter(at("2026-09-15T08:30:00Z"), UTC));
        assertEquals(at("2026-09-15T18:00:00Z"), dailyRule.nextAfter(at("2026-09-15T12:00:00Z"), UTC));
        assertEquals(at("2026-09-16T08:30:00Z"), dailyRule.nextAfter(at("2026-09-15T18:00:00Z"), UTC));

        // DST spring-forward: 02:30 shifts forward to 03:30 EDT (07:30Z), while 03:15 EDT is 07:15Z.
        // Multi-time selection must return the strictly earliest real instant > after (07:15Z before 07:30Z).
        ZoneId ny = ZoneId.of("America/New_York");
        ScheduleRule dstMulti = ScheduleRule.fromJson(new JSONObject().put("repeat", "daily")
                .put("times", new JSONArray().put("02:30").put("03:15")));
        assertEquals(at("2026-03-08T07:15:00Z"), dstMulti.nextAfter(at("2026-03-08T07:00:00Z"), ny));
        assertEquals(at("2026-03-08T07:30:00Z"), dstMulti.nextAfter(at("2026-03-08T07:15:00Z"), ny));
        assertEquals(at("2026-03-09T06:30:00Z"), dstMulti.nextAfter(at("2026-03-08T07:30:00Z"), ny));

        // Single-element times is valid on weekly/monthly/statutory repeats.
        ScheduleCalendar calendar = ScheduleCalendar.load(RuntimeEnvironment.getApplication());
        ZoneId china = ZoneId.of("Asia/Shanghai");
        ScheduleRule statutoryMulti = ScheduleRule.fromJson(new JSONObject().put("repeat", "statutoryWorkday")
                .put("times", new JSONArray().put("09:00").put("17:00")));
        assertEquals(at("2026-02-14T01:00:00Z"), statutoryMulti.nextAfter(at("2026-02-13T23:59:59Z"), china, calendar));
        assertEquals(at("2026-02-14T09:00:00Z"), statutoryMulti.nextAfter(at("2026-02-14T01:00:00Z"), china, calendar));
        assertEquals(at("2026-02-24T01:00:00Z"), statutoryMulti.nextAfter(at("2026-02-14T09:00:00Z"), china, calendar));

        // Mutual exclusion, once rejection, uniqueness, and 1..24 bounds.
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(
                new JSONObject().put("repeat", "daily").put("time", "08:00").put("times", new JSONArray().put("08:00"))));
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(
                new JSONObject().put("repeat", "once").put("times", new JSONArray().put("08:00"))));
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(
                new JSONObject().put("repeat", "daily").put("times", new JSONArray())));
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(
                new JSONObject().put("repeat", "daily").put("times", new JSONArray().put("08:00").put("08:00"))));
        JSONArray twentyFive = new JSONArray();
        for (int i = 0; i < 24; i++) twentyFive.put(String.format("%02d:00", i));
        twentyFive.put("23:30");
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(
                new JSONObject().put("repeat", "daily").put("times", twentyFive)));
    }

    @Test public void intervalUsesAnchorWithoutDriftAndValidatesRangeAndConflicts() throws Exception {
        long anchor = at("2026-09-15T08:00:00Z");
        ScheduleRule rule = ScheduleRule.fromJson(new JSONObject()
                .put("repeat", "interval").put("intervalMinutes", 30).put("intervalAnchorAt", anchor));
        // Before anchor -> first full period after anchor.
        assertEquals(at("2026-09-15T08:30:00Z"), rule.nextAfter(at("2026-09-15T07:55:00Z"), UTC));
        // Exactly at anchor or 1ms before first period -> first full period.
        assertEquals(at("2026-09-15T08:30:00Z"), rule.nextAfter(anchor, UTC));
        assertEquals(at("2026-09-15T08:30:00Z"), rule.nextAfter(at("2026-09-15T08:30:00Z") - 1L, UTC));
        // Exactly at first period -> second full period.
        assertEquals(at("2026-09-15T09:00:00Z"), rule.nextAfter(at("2026-09-15T08:30:00Z"), UTC));
        // After long pause / downtime -> resumes on the anchored grid with no drift.
        assertEquals(at("2026-09-15T10:30:00Z"), rule.nextAfter(at("2026-09-15T10:17:42Z"), UTC));

        // Max valid interval (525600 minutes = 365 days).
        ScheduleRule maxInterval = ScheduleRule.fromJson(new JSONObject()
                .put("repeat", "interval").put("intervalMinutes", 525600).put("intervalAnchorAt", anchor));
        assertEquals(anchor + 525_600L * 60_000L, maxInterval.nextAfter(anchor, UTC));

        // Reject invalid bounds, non-integers, and forbidden wall-clock fields.
        for (Object bad : new Object[]{0, -5, 525601, 1.5, "30", true}) {
            assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(
                    new JSONObject().put("repeat", "interval").put("intervalMinutes", bad)));
        }
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(
                new JSONObject().put("repeat", "interval").put("intervalMinutes", 15).put("time", "08:00")));
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(
                new JSONObject().put("repeat", "interval").put("intervalMinutes", 15)
                        .put("times", new JSONArray().put("08:00"))));
    }

    @Test public void cronHandlesOrSemanticsDenseDstCalendarFilterSearchLimitAndFieldValidation() throws Exception {
        // Both day-of-month (15) and weekday (Monday=1) restricted -> OR semantics.
        JSONObject orCron = new JSONObject().put("repeat", "cron").put("cron", "0 9 15 * 1")
                .put("cronFields", cronFields(
                        new JSONArray().put(0), new JSONArray().put(9), new JSONArray().put(15),
                        intRange(1, 12), new JSONArray().put(1), false, false));
        ScheduleRule orRule = ScheduleRule.fromJson(orCron);
        String padded = "0" + " ".repeat(247) + "9 15 * 1";
        assertEquals(256, padded.length());
        ScheduleRule.fromJson(orCron.put("cron", padded));
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(orCron.put("cron", padded + " ")));
        assertEquals(at("2026-09-14T09:00:00Z"), orRule.nextAfter(at("2026-09-13T09:00:00Z"), UTC)); // Monday
        assertEquals(at("2026-09-15T09:00:00Z"), orRule.nextAfter(at("2026-09-14T09:00:00Z"), UTC)); // 15th (Tue)
        assertEquals(at("2026-09-21T09:00:00Z"), orRule.nextAfter(at("2026-09-15T09:00:00Z"), UTC)); // Next Monday

        // Sunday is 0 when anyDay=true, anyWeekday=false.
        ScheduleRule sundayRule = ScheduleRule.fromJson(new JSONObject().put("repeat", "cron").put("cron", "0 9 * * 0")
                .put("cronFields", cronFields(
                        new JSONArray().put(0), new JSONArray().put(9), intRange(1, 31),
                        intRange(1, 12), new JSONArray().put(0), true, false)));
        assertEquals(at("2026-09-20T09:00:00Z"), sundayRule.nextAfter(at("2026-09-14T00:00:00Z"), UTC));
        assertEquals(at("2026-09-27T09:00:00Z"), sundayRule.nextAfter(at("2026-09-20T09:00:00Z"), UTC));

        // Apia skipped Friday 2011-12-30. On Saturday, do not replay Friday's remaining slots.
        ScheduleRule friday = ScheduleRule.fromJson(new JSONObject().put("repeat", "cron").put("cron", "0 9 * * FRI")
                .put("cronFields", cronFields(new JSONArray().put(0), new JSONArray().put(9),
                        intRange(1, 31), intRange(1, 12), new JSONArray().put(5), true, false)));
        assertEquals(at("2012-01-05T19:00:00Z"),
                friday.nextAfter(at("2011-12-30T12:00:00Z"), ZoneId.of("Pacific/Apia")));

        // Dense * * * * * fast path across day/year boundaries and DST gap/overlap.
        ScheduleRule dense = ScheduleRule.fromJson(new JSONObject().put("repeat", "cron").put("cron", "* * * * *")
                .put("cronFields", cronFields(
                        intRange(0, 59), intRange(0, 23), intRange(1, 31),
                        intRange(1, 12), intRange(0, 6), true, true)));
        assertEquals(at("2026-09-15T23:59:00Z"), dense.nextAfter(at("2026-09-15T23:58:30Z"), UTC));
        assertEquals(at("2026-09-16T00:00:00Z"), dense.nextAfter(at("2026-09-15T23:59:00Z"), UTC));
        assertEquals(at("2027-01-01T00:00:00Z"), dense.nextAfter(at("2026-12-31T23:59:00Z"), UTC));
        ZoneId ny = ZoneId.of("America/New_York");
        assertEquals(at("2026-03-08T07:00:00Z"), dense.nextAfter(at("2026-03-08T06:59:00Z"), ny));
        assertEquals(at("2026-03-08T07:01:00Z"), dense.nextAfter(at("2026-03-08T07:00:00Z"), ny));
        // Overlap: 01:59 EDT (05:59Z) jumps to 02:00 EST (07:00Z), never double-running 01:00..01:59.
        assertEquals(at("2026-11-01T05:59:00Z"), dense.nextAfter(at("2026-11-01T05:58:00Z"), ny));
        assertEquals(at("2026-11-01T07:00:00Z"), dense.nextAfter(at("2026-11-01T05:59:00Z"), ny));

        // Cron with calendarFilter + ScheduleCalendar.describe fallback text.
        ScheduleCalendar calendar = ScheduleCalendar.load(RuntimeEnvironment.getApplication());
        ZoneId china = ZoneId.of("Asia/Shanghai");
        ScheduleRule cronWorkday = ScheduleRule.fromJson(new JSONObject().put("repeat", "cron")
                .put("cron", "0 8 * * *")
                .put("calendarFilter", "statutoryWorkday")
                .put("cronFields", cronFields(
                        new JSONArray().put(0), new JSONArray().put(8), intRange(1, 31),
                        intRange(1, 12), intRange(0, 6), true, true)));
        assertTrue(cronWorkday.isStatutory());
        assertEquals(at("2026-02-14T00:00:00Z"), cronWorkday.nextAfter(at("2026-02-13T23:59:59Z"), china, calendar));
        assertEquals(at("2026-02-24T00:00:00Z"), cronWorkday.nextAfter(at("2026-02-14T00:00:00Z"), china, calendar));
        JSONObject info = new JSONObject();
        calendar.describe(info, cronWorkday, at("2027-12-31T00:00:00Z"), at("2028-01-03T00:00:00Z"), china);
        assertEquals("暂按周一至周五执行", info.getString("calendarFallback"));
        assertTrue(info.getString("calendarNotice").contains("2028"));

        // 12-year search bound rejects impossible Feb 31 and Saturday+statutoryWorkday in UTC.
        ScheduleRule feb31 = ScheduleRule.fromJson(new JSONObject().put("repeat", "cron").put("cron", "0 9 31 2 *")
                .put("cronFields", cronFields(
                        new JSONArray().put(0), new JSONArray().put(9), new JSONArray().put(31),
                        new JSONArray().put(2), intRange(0, 6), false, true)));
        assertThrows(IllegalArgumentException.class, () -> feb31.nextAfter(at("2026-01-01T00:00:00Z"), UTC));
        ScheduleRule satWorkday = ScheduleRule.fromJson(new JSONObject().put("repeat", "cron")
                .put("cron", "0 9 * * 6").put("calendarFilter", "statutoryWorkday")
                .put("cronFields", cronFields(
                        new JSONArray().put(0), new JSONArray().put(9), intRange(1, 31),
                        intRange(1, 12), new JSONArray().put(6), true, false)));
        assertThrows(IllegalArgumentException.class, () -> satWorkday.nextAfter(at("2026-01-01T00:00:00Z"), UTC, calendar));

        // Strict cronFields, 5-field cron, and calendarFilter-only-for-cron validation.
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(
                new JSONObject().put("repeat", "daily").put("time", "08:00").put("calendarFilter", "all")));
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(
                new JSONObject().put("repeat", "cron").put("cron", "0 0 9 * * *")
                        .put("cronFields", cronFields(new JSONArray().put(0), new JSONArray().put(9),
                                intRange(1, 31), intRange(1, 12), intRange(0, 6), true, true))));
        // Weekday 7 (must be 0..6), unsorted, duplicate, empty, or extra key rejected.
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(
                new JSONObject().put("repeat", "cron").put("cron", "0 9 * * 7")
                        .put("cronFields", cronFields(new JSONArray().put(0), new JSONArray().put(9),
                                intRange(1, 31), intRange(1, 12), new JSONArray().put(7), true, false))));
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(
                new JSONObject().put("repeat", "cron").put("cron", "0 9 * * *")
                        .put("cronFields", cronFields(new JSONArray().put(30).put(15), new JSONArray().put(9),
                                intRange(1, 31), intRange(1, 12), intRange(0, 6), true, true))));
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(
                new JSONObject().put("repeat", "cron").put("cron", "0 9 * * *")
                        .put("cronFields", cronFields(new JSONArray().put(15).put(15), new JSONArray().put(9),
                                intRange(1, 31), intRange(1, 12), intRange(0, 6), true, true))));
        assertThrows(IllegalArgumentException.class, () -> ScheduleRule.fromJson(
                new JSONObject().put("repeat", "cron").put("cron", "0 9 * * *")
                        .put("cronFields", cronFields(new JSONArray().put(0), new JSONArray().put(9),
                                intRange(1, 31), intRange(1, 12), intRange(0, 6), true, true).put("extra", true))));
    }
}
