import { describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import {
  isMissedFixedTimeRun,
  isSameSchedule,
  isValidTimeZone,
  nextCronRunAt,
  nextScheduledRunAt,
  normalizeTimeZone,
  parseCronExpression,
  parseTimeOfDay,
} from "./Schedule.ts";

describe("scheduled task schedule calculation", () => {
  it("parses 24-hour times", () => {
    expect(parseTimeOfDay("09:30")).toEqual({ hour: 9, minute: 30 });
    expect(parseTimeOfDay("23:59")).toEqual({ hour: 23, minute: 59 });
    expect(parseTimeOfDay("25:00")).toBeNull();
  });

  it("calculates interval schedules from the supplied instant", () => {
    const next = nextScheduledRunAt(
      { type: "interval", everyMs: 5 * 60_000 },
      DateTime.makeUnsafe("2026-07-01T16:00:00.000Z"),
    );
    expect(next ? DateTime.formatIso(DateTime.toUtc(next)) : null).toBe("2026-07-01T16:05:00.000Z");
  });

  it("clamps legacy sub-minute intervals to the one-minute execution floor", () => {
    const next = nextScheduledRunAt(
      { type: "interval", everyMs: 1_000 },
      DateTime.makeUnsafe("2026-07-01T16:00:00.000Z"),
    );
    expect(next ? DateTime.formatIso(DateTime.toUtc(next)) : null).toBe("2026-07-01T16:01:00.000Z");
  });

  it("skips to the next matching fixed-time weekday", () => {
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
      DateTime.makeZonedUnsafe(
        {
          year: 2026,
          month: 7,
          day: 3,
          hour: 10,
          minute: 0,
          second: 0,
          millisecond: 0,
        },
        { timeZone: "America/Los_Angeles", adjustForTimeZone: true },
      ),
    );
    const parts = next ? DateTime.toParts(next) : null;
    expect(parts?.weekDay).toBe(1);
    expect(parts?.hour).toBe(9);
    expect(parts?.minute).toBe(0);
  });

  it("skips fixed-time runs missed by more than the grace window", () => {
    const fixedTime = { type: "fixed_time", timeOfDay: "09:00" } as const;
    const dueAt = DateTime.makeUnsafe("2026-07-01T09:00:00.000Z");
    const withinGrace = DateTime.makeUnsafe("2026-07-01T09:05:00.000Z");
    const pastGrace = DateTime.makeUnsafe("2026-07-01T15:00:00.000Z");
    // A run only slightly late (poll jitter, short sleep) still fires.
    expect(isMissedFixedTimeRun(fixedTime, dueAt, withinGrace)).toBe(false);
    // A run hours past its slot is skipped and rescheduled instead.
    expect(isMissedFixedTimeRun(fixedTime, dueAt, pastGrace)).toBe(true);
    // Interval schedules always catch up with a single run, never skip.
    expect(isMissedFixedTimeRun({ type: "interval", everyMs: 60_000 }, dueAt, pastGrace)).toBe(
      false,
    );
  });

  it("compares schedules structurally", () => {
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 60_000 }),
    ).toBe(true);
    expect(
      isSameSchedule({ type: "interval", everyMs: 60_000 }, { type: "interval", everyMs: 30_000 }),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
      ),
    ).toBe(true);
    // Weekday masks are sets: order and duplicates do not change firing.
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [5, 1] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 5, 5] },
      ),
    ).toBe(true);
    // Omitted, empty, and all-seven masks all mean daily.
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [] },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2] },
        { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 3] },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00" },
        { type: "fixed_time", timeOfDay: "09:30" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "interval", everyMs: 60_000 },
        { type: "fixed_time", timeOfDay: "09:00" },
      ),
    ).toBe(false);
  });

  it.each([
    ["9:00", "09:00"],
    ["09:00", "9:00"],
    ["0:30", "00:30"],
  ])("treats %s and %s as the same fixed-time schedule", (before, after) => {
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: before },
        { type: "fixed_time", timeOfDay: after },
      ),
    ).toBe(true);
  });

  it("handles DST spring-forward nonexistent gap times by advancing to the first valid instant after the gap", () => {
    // America/New_York springs forward on 2026-03-08: 02:00 EST jumps straight to 03:00 EDT (07:00Z).
    const beforeGap = DateTime.makeZonedUnsafe(
      { year: 2026, month: 3, day: 8, hour: 1, minute: 30, second: 0, millisecond: 0 },
      { timeZone: "America/New_York", adjustForTimeZone: true },
    );
    const next = nextScheduledRunAt({ type: "fixed_time", timeOfDay: "02:30" }, beforeGap);
    expect(next).not.toBeNull();
    expect(DateTime.formatIso(DateTime.toUtc(next!))).toBe("2026-03-08T07:00:00.000Z");
    const parts = DateTime.toParts(next!);
    expect(parts.day).toBe(8);
    expect(parts.hour).toBe(3);
    expect(parts.minute).toBe(0);
  });

  it("handles DST fall-back ambiguous times by firing once at the first occurrence and never double-firing", () => {
    // America/New_York falls back on 2026-11-01: 01:00-02:00 occurs twice (EDT = UTC-4, then EST = UTC-5).
    const beforeFirst = DateTime.makeUnsafe("2026-11-01T05:00:00.000Z"); // 01:00 EDT
    const first = nextScheduledRunAt({ type: "fixed_time", timeOfDay: "01:30" }, beforeFirst, {
      timeZone: "America/New_York",
    });
    // Fires at first occurrence: 01:30 EDT (05:30Z).
    expect(DateTime.formatIso(DateTime.toUtc(first!))).toBe("2026-11-01T05:30:00.000Z");

    // Immediately after first occurrence (01:30 EDT) -> advances to Nov 2 01:30 EST (06:30Z), NOT Nov 1 01:30 EST!
    const afterFirst = nextScheduledRunAt({ type: "fixed_time", timeOfDay: "01:30" }, first!, {
      timeZone: "America/New_York",
    });
    expect(DateTime.formatIso(DateTime.toUtc(afterFirst!))).toBe("2026-11-02T06:30:00.000Z");

    // Even at 01:15 EST (06:15Z, second pass through 01:xx) -> still advances to Nov 2 01:30 EST!
    const duringSecondPass = DateTime.makeUnsafe("2026-11-01T06:15:00.000Z");
    const afterSecondPass = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "01:30" },
      duringSecondPass,
      { timeZone: "America/New_York" },
    );
    expect(DateTime.formatIso(DateTime.toUtc(afterSecondPass!))).toBe("2026-11-02T06:30:00.000Z");
  });

  it("supports explicit IANA timezones and validates timezone names", () => {
    expect(isValidTimeZone("Asia/Tokyo")).toBe(true);
    expect(isValidTimeZone("Europe/Paris")).toBe(true);
    expect(isValidTimeZone("Not/A_Real_Zone")).toBe(false);

    // 2026-07-01 00:00Z is 09:00 Asia/Tokyo -> next 09:00 Tokyo is July 2 00:00Z.
    const next = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "09:00" },
      DateTime.makeUnsafe("2026-07-01T00:00:00.000Z"),
      { timeZone: "Asia/Tokyo" },
    );
    expect(DateTime.formatIso(DateTime.toUtc(next!))).toBe("2026-07-02T00:00:00.000Z");
    expect(
      nextScheduledRunAt(
        { type: "fixed_time", timeOfDay: "09:00" },
        DateTime.makeUnsafe("2026-07-01T00:00:00.000Z"),
        { timeZone: "Invalid/Zone" },
      ),
    ).toBeNull();
  });

  it("parses and computes standard 5-field cron expressions with timezone, DST, leap-year, and Vixie semantics", () => {
    // Steps, ranges, named days: every 15m 9:00-17:45 Mon-Fri in UTC.
    const parsed = parseCronExpression("*/15 9-17 * * MON-FRI");
    expect(parsed).not.toBeNull();
    const fridayLate = DateTime.makeUnsafe("2026-07-03T17:45:00.000Z"); // Friday
    const mondayMorning = nextCronRunAt(parsed!, fridayLate, { timeZone: "UTC" });
    expect(DateTime.formatIso(DateTime.toUtc(mondayMorning!))).toBe("2026-07-06T09:00:00.000Z");

    // Shorthand + Sunday as 7.
    expect(parseCronExpression("@daily")).not.toBeNull();
    const sunday = nextCronRunAt("0 12 * * 7", DateTime.makeUnsafe("2026-07-03T12:00:00.000Z"), {
      timeZone: "UTC",
    });
    expect(DateTime.formatIso(DateTime.toUtc(sunday!))).toBe("2026-07-05T12:00:00.000Z");

    // Leap year Feb 29 (2028 is a leap year).
    const leap = nextCronRunAt("0 0 29 2 *", DateTime.makeUnsafe("2026-07-01T00:00:00.000Z"), {
      timeZone: "UTC",
    });
    expect(DateTime.formatIso(DateTime.toUtc(leap!))).toBe("2028-02-29T00:00:00.000Z");

    // DST fall-back single-fire for cron.
    const cronFallBackFirst = nextCronRunAt(
      "30 1 * * *",
      DateTime.makeUnsafe("2026-11-01T05:00:00.000Z"),
      { timeZone: "America/New_York" },
    );
    expect(DateTime.formatIso(DateTime.toUtc(cronFallBackFirst!))).toBe("2026-11-01T05:30:00.000Z");
    const cronFallBackSecond = nextCronRunAt("30 1 * * *", cronFallBackFirst!, {
      timeZone: "America/New_York",
    });
    expect(DateTime.formatIso(DateTime.toUtc(cronFallBackSecond!))).toBe(
      "2026-11-02T06:30:00.000Z",
    );

    // Impossible date & malformed expressions return null cleanly.
    expect(
      nextCronRunAt("0 0 31 2 *", DateTime.makeUnsafe("2026-07-01T00:00:00.000Z"), {
        timeZone: "UTC",
      }),
    ).toBeNull();
    expect(parseCronExpression("60 * * * *")).toBeNull();
    expect(parseCronExpression("* * *")).toBeNull();
    // Day-of-week `7-7` means Sunday only (`{0}`), and inverted `7-5` is rejected as invalid.
    const sunOnly = parseCronExpression("0 9 * * 7-7");
    expect(sunOnly).not.toBeNull();
    expect([...sunOnly!.daysOfWeek]).toEqual([0]);
    expect(parseCronExpression("0 9 * * 7-5")).toBeNull();
  });

  it("handles Eastern Hemisphere and European DST fall-back and spring-forward transitions accurately", () => {
    // Australia/Sydney fall-back on 2026-04-05: 03:00 AEDT (UTC+11) falls back to 02:00 AEST (UTC+10) at 2026-04-04T16:00Z.
    // First occurrence of 02:30 is 02:30 AEDT = 2026-04-04T15:30:00.000Z.
    const sydneyBeforeFallBack = DateTime.makeUnsafe("2026-04-04T15:00:00.000Z"); // 02:00 AEDT
    const sydneyFirst = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "02:30" },
      sydneyBeforeFallBack,
      { timeZone: "Australia/Sydney" },
    );
    expect(DateTime.formatIso(DateTime.toUtc(sydneyFirst!))).toBe("2026-04-04T15:30:00.000Z");
    // Immediately after first occurrence -> next day 02:30 AEST = 2026-04-05T16:30:00.000Z (NEVER double-fires at 16:30Z on Apr 4!).
    const sydneyNext = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "02:30" },
      sydneyFirst!,
      { timeZone: "Australia/Sydney" },
    );
    expect(DateTime.formatIso(DateTime.toUtc(sydneyNext!))).toBe("2026-04-05T16:30:00.000Z");

    // Australia/Sydney spring-forward on 2026-10-04: 02:00 AEST jumps to 03:00 AEDT at 2026-10-03T16:00:00.000Z.
    const sydneySpring = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "02:30" },
      DateTime.makeUnsafe("2026-10-03T15:00:00.000Z"), // 01:00 AEST
      { timeZone: "Australia/Sydney" },
    );
    expect(DateTime.formatIso(DateTime.toUtc(sydneySpring!))).toBe("2026-10-03T16:00:00.000Z");

    // Pacific/Auckland fall-back on 2026-04-05: 03:00 NZDT (UTC+13) -> 02:00 NZST (UTC+12) at 2026-04-04T14:00:00.000Z.
    // First occurrence of 02:30 is 02:30 NZDT = 2026-04-04T13:30:00.000Z.
    const aucklandFirst = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "02:30" },
      DateTime.makeUnsafe("2026-04-04T13:00:00.000Z"), // 02:00 NZDT
      { timeZone: "Pacific/Auckland" },
    );
    expect(DateTime.formatIso(DateTime.toUtc(aucklandFirst!))).toBe("2026-04-04T13:30:00.000Z");
    const aucklandNext = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "02:30" },
      aucklandFirst!,
      { timeZone: "Pacific/Auckland" },
    );
    expect(DateTime.formatIso(DateTime.toUtc(aucklandNext!))).toBe("2026-04-05T14:30:00.000Z");

    // Pacific/Auckland spring-forward on 2026-09-27: 02:00 NZST jumps to 03:00 NZDT at 2026-09-26T14:00:00.000Z.
    const aucklandSpring = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "02:30" },
      DateTime.makeUnsafe("2026-09-26T13:00:00.000Z"), // 01:00 NZST
      { timeZone: "Pacific/Auckland" },
    );
    expect(DateTime.formatIso(DateTime.toUtc(aucklandSpring!))).toBe("2026-09-26T14:00:00.000Z");

    // Europe/Paris fall-back on 2026-10-25: 03:00 CEST (UTC+2) -> 02:00 CET (UTC+1) at 2026-10-25T01:00:00.000Z.
    // First occurrence of 02:30 is 02:30 CEST = 2026-10-25T00:30:00.000Z.
    const parisFirst = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "02:30" },
      DateTime.makeUnsafe("2026-10-25T00:00:00.000Z"), // 02:00 CEST
      { timeZone: "Europe/Paris" },
    );
    expect(DateTime.formatIso(DateTime.toUtc(parisFirst!))).toBe("2026-10-25T00:30:00.000Z");
    const parisNext = nextScheduledRunAt({ type: "fixed_time", timeOfDay: "02:30" }, parisFirst!, {
      timeZone: "Europe/Paris",
    });
    expect(DateTime.formatIso(DateTime.toUtc(parisNext!))).toBe("2026-10-26T01:30:00.000Z");

    // Europe/Paris spring-forward on 2026-03-29: 02:00 CET jumps to 03:00 CEST at 2026-03-29T01:00:00.000Z.
    const parisSpring = nextScheduledRunAt(
      { type: "fixed_time", timeOfDay: "02:30" },
      DateTime.makeUnsafe("2026-03-29T00:00:00.000Z"), // 01:00 CET
      { timeZone: "Europe/Paris" },
    );
    expect(DateTime.formatIso(DateTime.toUtc(parisSpring!))).toBe("2026-03-29T01:00:00.000Z");
  });

  it("supports Sunday wrap-around cron weekday ranges, cron schedules, and timezone-aware equality", () => {
    const friSun = parseCronExpression("0 10 * * FRI-SUN");
    expect(friSun).not.toBeNull();
    expect([...friSun!.daysOfWeek].toSorted((a, b) => a - b)).toEqual([0, 5, 6]);

    const monSun = parseCronExpression("0 10 * * MON-SUN");
    expect(monSun).not.toBeNull();
    expect([...monSun!.daysOfWeek].toSorted((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6]);

    const satSun = parseCronExpression("0 10 * * SAT-SUN");
    expect(satSun).not.toBeNull();
    expect([...satSun!.daysOfWeek].toSorted((a, b) => a - b)).toEqual([0, 6]);

    const numFriSun = parseCronExpression("0 10 * * 5-SUN");
    expect(numFriSun).not.toBeNull();
    expect([...numFriSun!.daysOfWeek].toSorted((a, b) => a - b)).toEqual([0, 5, 6]);

    // Invalid backward non-Sunday range still fails.
    expect(parseCronExpression("0 10 * * FRI-MON")).toBeNull();

    // nextScheduledRunAt & isMissedFixedTimeRun handle extended cron schedules directly.
    const cronSchedule = {
      type: "cron" as const,
      expression: "30 9 * * FRI-SUN",
      timeZone: "America/New_York",
    };
    const next = nextScheduledRunAt(
      cronSchedule,
      DateTime.makeUnsafe("2026-07-04T13:30:00.000Z"), // Saturday 09:30 EDT
    );
    // Next match is Sunday 2026-07-05 09:30 EDT = 13:30Z.
    expect(DateTime.formatIso(DateTime.toUtc(next!))).toBe("2026-07-05T13:30:00.000Z");
    expect(
      isMissedFixedTimeRun(
        cronSchedule,
        DateTime.makeUnsafe("2026-07-05T13:30:00.000Z"),
        DateTime.makeUnsafe("2026-07-05T14:00:00.000Z"),
      ),
    ).toBe(true);
    expect(
      isMissedFixedTimeRun(
        cronSchedule,
        DateTime.makeUnsafe("2026-07-05T13:30:00.000Z"),
        DateTime.makeUnsafe("2026-07-05T13:35:00.000Z"),
      ),
    ).toBe(false);

    // Timezone normalization & semantic equality across timeZone and cron forms.
    expect(normalizeTimeZone("america/new_york")).toBe("America/New_York");
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "9:00", timeZone: "america/new_york" },
        { type: "fixed_time", timeOfDay: "09:00", timeZone: "America/New_York" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "fixed_time", timeOfDay: "09:00", timeZone: "America/New_York" },
        { type: "fixed_time", timeOfDay: "09:00", timeZone: "Europe/Paris" },
      ),
    ).toBe(false);
    expect(
      isSameSchedule(
        { type: "cron", expression: "@daily", timeZone: "UTC" },
        { type: "cron", expression: "0 0 * * *", timeZone: "utc" },
      ),
    ).toBe(true);
    expect(
      isSameSchedule(
        { type: "cron", expression: "0 0 * * *", timeZone: "UTC" },
        { type: "cron", expression: "0 0 * * *", timeZone: "America/New_York" },
      ),
    ).toBe(false);
  });

  it("rejects impossible calendar dates in cron expressions while keeping Feb 29 valid", () => {
    expect(parseCronExpression("0 0 31 2 *")).toBeNull();
    expect(parseCronExpression("0 0 30 2 *")).toBeNull();
    expect(parseCronExpression("0 0 31 4 *")).toBeNull();
    expect(parseCronExpression("0 0 31 6,9,11 *")).toBeNull();
    expect(parseCronExpression("0 0 29 2 *")).not.toBeNull();
    expect(parseCronExpression("0 0 31 2,3 *")).not.toBeNull();
    // Standard cron OR semantics when both dom and dow are non-wildcard.
    expect(parseCronExpression("0 0 31 2 MON")).not.toBeNull();
  });
});
