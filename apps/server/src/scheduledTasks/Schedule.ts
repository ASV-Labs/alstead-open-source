import { MIN_SCHEDULED_TASK_INTERVAL_MS, type ScheduledTaskSchedule } from "@alstead/contracts";
import * as DateTime from "effect/DateTime";

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;

export interface ScheduleCalculationOptions {
  /** Optional IANA timezone identifier (e.g. `"America/New_York"`, `"UTC"`). */
  readonly timeZone?: string | undefined;
}

/**
 * Server-side schedule representation extending the wire contract's `ScheduledTaskSchedule`
 * with optional IANA timezone and standard 5-field cron schedules while remaining 100%
 * backward-compatible with `@alstead/contracts`.
 */
export type ExtendedScheduledTaskSchedule =
  | ScheduledTaskSchedule
  | (Extract<ScheduledTaskSchedule, { readonly type: "fixed_time" }> & {
      readonly timeZone?: string | null | undefined;
    })
  | {
      readonly type: "cron";
      readonly expression: string;
      readonly timeZone?: string | null | undefined;
    };

interface WallClockParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekDay: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

const WEEKDAY_SHORT_TO_INDEX: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

const MAX_FORMATTER_CACHE_SIZE = 128;
const formatterCache = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timeZone: string): Intl.DateTimeFormat {
  const lookupKey = timeZone.trim().toLowerCase();
  const existing = formatterCache.get(lookupKey);
  if (existing !== undefined) return existing;
  const created = new Intl.DateTimeFormat("en-US", {
    timeZone: timeZone.trim(),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const canonicalKey = created.resolvedOptions().timeZone.toLowerCase();
  const existingCanonical = formatterCache.get(canonicalKey);
  if (existingCanonical !== undefined) return existingCanonical;
  if (formatterCache.size >= MAX_FORMATTER_CACHE_SIZE) {
    const oldestKey = formatterCache.keys().next().value;
    if (oldestKey !== undefined) {
      formatterCache.delete(oldestKey);
    }
  }
  formatterCache.set(canonicalKey, created);
  return created;
}

/** Returns the canonical IANA timezone identifier if valid, or `null` otherwise. */
export function normalizeTimeZone(timeZone: string): string | null {
  const trimmed = timeZone.trim();
  if (trimmed.length === 0) return null;
  try {
    return getFormatter(trimmed).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

/** Returns true iff `timeZone` is a valid IANA timezone identifier supported by Intl. */
export function isValidTimeZone(timeZone: string): boolean {
  return normalizeTimeZone(timeZone) !== null;
}

function getZonedParts(epochMs: number, timeZone: string): WallClockParts {
  const parts = getFormatter(timeZone).formatToParts(epochMs);
  let year = 0;
  let month = 1;
  let day = 1;
  let weekDay = 0;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number(part.value);
        break;
      case "month":
        month = Number(part.value);
        break;
      case "day":
        day = Number(part.value);
        break;
      case "weekday":
        weekDay = WEEKDAY_SHORT_TO_INDEX[part.value] ?? 0;
        break;
      case "hour":
        hour = Number(part.value) % 24;
        break;
      case "minute":
        minute = Number(part.value);
        break;
      case "second":
        second = Number(part.value);
        break;
    }
  }
  return { year, month, day, weekDay, hour, minute, second };
}

function getTimeZoneOffsetMs(epochMs: number, timeZone: string): number {
  const truncatedSec = Math.floor(epochMs / 1000) * 1000;
  const parts = getZonedParts(truncatedSec, timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return asUtc - truncatedSec;
}

function compareWallClock(
  a: Pick<WallClockParts, "year" | "month" | "day" | "hour" | "minute">,
  b: Pick<WallClockParts, "year" | "month" | "day" | "hour" | "minute">,
): number {
  if (a.year !== b.year) return a.year - b.year;
  if (a.month !== b.month) return a.month - b.month;
  if (a.day !== b.day) return a.day - b.day;
  if (a.hour !== b.hour) return a.hour - b.hour;
  return a.minute - b.minute;
}

/**
 * Resolves a local wall-clock `(year, month, day, hour, minute)` in `timeZone`
 * to an exact UTC epoch millisecond, handling DST transitions deterministically:
 * - Fall-back (ambiguous): selects the FIRST occurrence so daily/cron jobs never double-fire.
 * - Spring-forward (nonexistent gap): advances to the exact first valid instant after the gap
 *   so scheduled jobs never silently skip a day or drift backwards.
 */
function resolveWallClockToEpochMs(
  target: {
    readonly year: number;
    readonly month: number;
    readonly day: number;
    readonly hour: number;
    readonly minute: number;
  },
  timeZone: string,
): number {
  const utcGuess = Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute);
  // First approximate the real UTC epoch for this wall-clock time so ±3h
  // straddles DST transitions in EVERY hemisphere (including UTC+10..+14
  // zones like Australia/Sydney and Pacific/Auckland where utcGuess alone
  // can sit 10+ hours away from the actual transition instant).
  const approxOffset = getTimeZoneOffsetMs(utcGuess, timeZone);
  const approxEpoch = utcGuess - approxOffset;
  const offsetBefore = getTimeZoneOffsetMs(approxEpoch - 3 * HOUR_MS, timeZone);
  const offsetAfter = getTimeZoneOffsetMs(approxEpoch + 3 * HOUR_MS, timeZone);
  const candidate1 = utcGuess - offsetBefore;
  const candidate2 = utcGuess - offsetAfter;
  const parts1 = getZonedParts(candidate1, timeZone);
  const match1 = compareWallClock(parts1, target) === 0;
  const parts2 = candidate2 === candidate1 ? parts1 : getZonedParts(candidate2, timeZone);
  const match2 = candidate2 === candidate1 ? match1 : compareWallClock(parts2, target) === 0;

  if (match1 && match2) {
    // Normal time or fall-back ambiguous time: always choose the earliest instant.
    return Math.min(candidate1, candidate2);
  }
  if (match1) return candidate1;
  if (match2) return candidate2;

  // Nonexistent spring-forward gap time: binary-search the first valid minute >= target.
  let loMin = Math.floor((Math.min(candidate1, candidate2, approxEpoch) - 3 * HOUR_MS) / MINUTE_MS);
  let hiMin = Math.ceil((Math.max(candidate1, candidate2, approxEpoch) + 3 * HOUR_MS) / MINUTE_MS);
  while (loMin < hiMin) {
    const mid = Math.floor((loMin + hiMin) / 2);
    const midParts = getZonedParts(mid * MINUTE_MS, timeZone);
    if (compareWallClock(midParts, target) < 0) {
      loMin = mid + 1;
    } else {
      hiMin = mid;
    }
  }
  return loMin * MINUTE_MS;
}

function addCalendarDays(
  date: { readonly year: number; readonly month: number; readonly day: number },
  deltaDays: number,
): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly weekDay: number;
} {
  const shifted = DateTime.toPartsUtc(
    DateTime.makeUnsafe(Date.UTC(date.year, date.month - 1, date.day + deltaDays)),
  );
  return {
    year: shifted.year,
    month: shifted.month,
    day: shifted.day,
    weekDay: shifted.weekDay,
  };
}

type ResolvedZone =
  | { readonly kind: "iana"; readonly id: string; readonly outputZone: DateTime.TimeZone | null }
  | { readonly kind: "offset"; readonly offsetMs: number; readonly outputZone: DateTime.TimeZone };

function resolveZone(
  from: DateTime.DateTime,
  options?: ScheduleCalculationOptions,
): ResolvedZone | null {
  const explicitTz = options?.timeZone?.trim();
  if (explicitTz !== undefined && explicitTz.length > 0) {
    const canonical = normalizeTimeZone(explicitTz);
    if (canonical === null) return null;
    return {
      kind: "iana",
      id: canonical,
      outputZone: DateTime.zoneMakeNamedUnsafe(canonical),
    };
  }
  if (DateTime.isZoned(from)) {
    const zone = from.zone;
    if (zone._tag === "Named") {
      return { kind: "iana", id: zone.id, outputZone: zone };
    }
    return { kind: "offset", offsetMs: zone.offset, outputZone: zone };
  }
  return { kind: "iana", id: "UTC", outputZone: null };
}

function wrapEpoch(epochMs: number, zone: ResolvedZone): DateTime.DateTime {
  if (zone.outputZone === null) {
    return DateTime.makeUnsafe(epochMs);
  }
  return DateTime.makeZonedUnsafe(epochMs, { timeZone: zone.outputZone });
}

function getZonePartsAt(epochMs: number, zone: ResolvedZone): WallClockParts {
  if (zone.kind === "iana") {
    return getZonedParts(epochMs, zone.id);
  }
  const shifted = DateTime.toPartsUtc(DateTime.makeUnsafe(epochMs + zone.offsetMs));
  return {
    year: shifted.year,
    month: shifted.month,
    day: shifted.day,
    weekDay: shifted.weekDay,
    hour: shifted.hour,
    minute: shifted.minute,
    second: shifted.second,
  };
}

function resolveZoneWallClock(
  target: {
    readonly year: number;
    readonly month: number;
    readonly day: number;
    readonly hour: number;
    readonly minute: number;
  },
  zone: ResolvedZone,
): number {
  if (zone.kind === "iana") {
    return resolveWallClockToEpochMs(target, zone.id);
  }
  return (
    Date.UTC(target.year, target.month - 1, target.day, target.hour, target.minute) - zone.offsetMs
  );
}

export function parseTimeOfDay(value: string): { hour: number; minute: number } | null {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  return { hour: Number(match[1]), minute: Number(match[2]) };
}

export function nextScheduledRunAt(
  schedule: ExtendedScheduledTaskSchedule,
  from: DateTime.DateTime,
  options?: ScheduleCalculationOptions,
): DateTime.DateTime | null {
  if (schedule.type === "webhook") return null;
  if (schedule.type === "interval") {
    // Persisted rows created before the one-minute floor remain readable, but
    // they must not retain their old high-frequency execution rate.
    return DateTime.add(from, {
      milliseconds: Math.max(schedule.everyMs, MIN_SCHEDULED_TASK_INTERVAL_MS),
    });
  }
  if (schedule.type === "cron") {
    return nextCronRunAt(schedule.expression, from, {
      timeZone: options?.timeZone ?? schedule.timeZone ?? undefined,
    });
  }

  const time = parseTimeOfDay(schedule.timeOfDay);
  if (time === null) return null;
  const scheduleTimeZone =
    "timeZone" in schedule && typeof schedule.timeZone === "string" ? schedule.timeZone : undefined;
  const zone = resolveZone(from, {
    timeZone: options?.timeZone ?? scheduleTimeZone,
  });
  if (zone === null) return null;

  const weekdays =
    schedule.weekdays && schedule.weekdays.length > 0 ? new Set(schedule.weekdays) : null;
  const fromEpochMs = DateTime.toEpochMillis(from);
  const fromParts = getZonePartsAt(fromEpochMs, zone);

  for (let offset = 0; offset <= 8; offset += 1) {
    const day = addCalendarDays(fromParts, offset);
    if (weekdays !== null && !weekdays.has(day.weekDay)) continue;
    const candidateEpochMs = resolveZoneWallClock(
      {
        year: day.year,
        month: day.month,
        day: day.day,
        hour: time.hour,
        minute: time.minute,
      },
      zone,
    );
    if (candidateEpochMs <= fromEpochMs) continue;
    return wrapEpoch(candidateEpochMs, zone);
  }
  return null;
}

// ---- Standard 5-field cron helpers (timezone & DST safe) --------------------

export interface ParsedCronExpression {
  readonly source: string;
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly dayOfMonthWildcard: boolean;
  readonly dayOfWeekWildcard: boolean;
}

const CRON_SHORTHANDS: Readonly<Record<string, string>> = {
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
  "@monthly": "0 0 1 * *",
  "@weekly": "0 0 * * 0",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@hourly": "0 * * * *",
};

const MONTH_NAMES: Readonly<Record<string, number>> = {
  jan: 1,
  feb: 2,
  mar: 3,
  apr: 4,
  may: 5,
  jun: 6,
  jul: 7,
  aug: 8,
  sep: 9,
  oct: 10,
  nov: 11,
  dec: 12,
};

const DOW_NAMES: Readonly<Record<string, number>> = {
  sun: 0,
  mon: 1,
  tue: 2,
  wed: 3,
  thu: 4,
  fri: 5,
  sat: 6,
};

function parseCronToken(
  token: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  wrapSevenToZero = false,
): number | null {
  const lower = token.toLowerCase();
  if (names !== undefined && lower in names) {
    return names[lower]!;
  }
  if (!/^\d+$/.test(lower)) return null;
  const num = Number(lower);
  if (!Number.isInteger(num)) return null;
  if (wrapSevenToZero && num === 7) return 0;
  if (num < min || num > max) return null;
  return num;
}

function parseCronField(
  rawField: string,
  min: number,
  max: number,
  names?: Readonly<Record<string, number>>,
  wrapSevenToZero = false,
): { readonly values: ReadonlySet<number>; readonly wildcard: boolean } | null {
  const trimmed = rawField.trim();
  if (trimmed.length === 0) return null;
  const values = new Set<number>();
  const segments = trimmed.split(",");
  const wildcard = trimmed === "*";

  for (const segment of segments) {
    const slashParts = segment.split("/");
    if (slashParts.length > 2) return null;
    const rangePart = slashParts[0]!;
    const stepPart = slashParts[1];
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d+$/.test(stepPart)) return null;
      step = Number(stepPart);
      if (!Number.isInteger(step) || step <= 0) return null;
    }

    if (rangePart === "*") {
      for (let v = min; v <= max; v += step) {
        values.add(wrapSevenToZero && v === 7 ? 0 : v);
      }
      continue;
    }

    const dashParts = rangePart.split("-");
    if (dashParts.length > 2) return null;
    if (dashParts.length === 1) {
      const start = parseCronToken(dashParts[0]!, min, max, names, wrapSevenToZero);
      if (start === null) return null;
      if (stepPart === undefined) {
        values.add(start);
      } else {
        for (let v = start; v <= max; v += step) {
          values.add(wrapSevenToZero && v === 7 ? 0 : v);
        }
      }
      continue;
    }

    const startRaw = dashParts[0]!.toLowerCase();
    const endRaw = dashParts[1]!.toLowerCase();
    const start =
      wrapSevenToZero && startRaw === "7"
        ? 7
        : parseCronToken(startRaw, min, max, names, wrapSevenToZero);
    // Allow Sunday at the end of a day-of-week range (e.g. `FRI-SUN`, `MON-SUN`, `5-7`, `0-7`, `7-7`),
    // while rejecting inverted ranges like `7-5`.
    const end =
      wrapSevenToZero && (endRaw === "7" || (endRaw === "sun" && start !== null && start > 0))
        ? 7
        : parseCronToken(endRaw, min, max, names, wrapSevenToZero);
    if (start === null || end === null || start > end) return null;
    for (let v = start; v <= end; v += step) {
      values.add(wrapSevenToZero && v === 7 ? 0 : v);
    }
  }

  return values.size > 0 ? { values, wildcard } : null;
}

const MAX_DAYS_IN_MONTH: Readonly<Record<number, number>> = {
  1: 31,
  2: 29,
  3: 31,
  4: 30,
  5: 31,
  6: 30,
  7: 31,
  8: 31,
  9: 30,
  10: 31,
  11: 30,
  12: 31,
};

/** Parses a standard 5-field cron expression (`min hour dom month dow`) or `@daily`/`@hourly` shorthand. */
export function parseCronExpression(expression: string): ParsedCronExpression | null {
  const normalized = expression.trim().replace(/\s+/g, " ");
  if (normalized.length === 0) return null;
  const expanded = CRON_SHORTHANDS[normalized.toLowerCase()] ?? normalized;
  const fields = expanded.split(" ");
  if (fields.length !== 5) return null;

  const minute = parseCronField(fields[0]!, 0, 59);
  const hour = parseCronField(fields[1]!, 0, 23);
  const dom = parseCronField(fields[2]!, 1, 31);
  const month = parseCronField(fields[3]!, 1, 12, MONTH_NAMES);
  const dow = parseCronField(fields[4]!, 0, 6, DOW_NAMES, true);
  if (!minute || !hour || !dom || !month || !dow) return null;

  // Reject impossible day-of-month/month combinations (e.g. Feb 30/31, Apr 31) when
  // day-of-week is wildcard (AND semantics), while still allowing Feb 29 for leap years.
  if (!dom.wildcard && dow.wildcard) {
    let hasValidDate = false;
    for (const m of month.values) {
      const maxDay = MAX_DAYS_IN_MONTH[m] ?? 31;
      for (const d of dom.values) {
        if (d <= maxDay) {
          hasValidDate = true;
          break;
        }
      }
      if (hasValidDate) break;
    }
    if (!hasValidDate) return null;
  }

  return {
    source: normalized,
    minutes: minute.values,
    hours: hour.values,
    daysOfMonth: dom.values,
    months: month.values,
    daysOfWeek: dow.values,
    dayOfMonthWildcard: dom.wildcard,
    dayOfWeekWildcard: dow.wildcard,
  };
}

/**
 * Computes the next firing instant for a standard 5-field cron expression after `from`,
 * respecting optional IANA timezone and DST transitions (single-fire on fall-back,
 * gap-advance on spring-forward). Returns `null` for invalid or unsatisfiable expressions.
 */
export function nextCronRunAt(
  expression: string | ParsedCronExpression,
  from: DateTime.DateTime,
  options?: ScheduleCalculationOptions,
): DateTime.DateTime | null {
  const parsed = typeof expression === "string" ? parseCronExpression(expression) : expression;
  if (parsed === null) return null;
  const zone = resolveZone(from, options);
  if (zone === null) return null;

  const fromEpochMs = DateTime.toEpochMillis(from);
  const fromParts = getZonePartsAt(fromEpochMs, zone);
  const sortedHours = [...parsed.hours].toSorted((a, b) => a - b);
  const sortedMinutes = [...parsed.minutes].toSorted((a, b) => a - b);

  // Search up to 4 full years + 1 week (covers leap-year Feb 29 schedules).
  const MAX_SEARCH_DAYS = 1468;
  for (let dayOffset = 0; dayOffset <= MAX_SEARCH_DAYS; dayOffset += 1) {
    const day = addCalendarDays(fromParts, dayOffset);
    if (!parsed.months.has(day.month)) continue;
    const domMatch = parsed.daysOfMonth.has(day.day);
    const dowMatch = parsed.daysOfWeek.has(day.weekDay);
    const dayMatches =
      !parsed.dayOfMonthWildcard && !parsed.dayOfWeekWildcard
        ? domMatch || dowMatch
        : domMatch && dowMatch;
    if (!dayMatches) continue;

    for (const hour of sortedHours) {
      for (const minute of sortedMinutes) {
        const candidateEpochMs = resolveZoneWallClock(
          {
            year: day.year,
            month: day.month,
            day: day.day,
            hour,
            minute,
          },
          zone,
        );
        if (candidateEpochMs <= fromEpochMs) continue;
        return wrapEpoch(candidateEpochMs, zone);
      }
    }
  }
  return null;
}

/**
 * Canonical form of a weekday mask, mirroring how `nextScheduledRunAt` reads
 * it: order and duplicates are irrelevant, and an empty/omitted mask means the
 * same as explicitly listing all seven days — daily.
 */
function weekdayKey(weekdays: ReadonlyArray<number> | undefined): string {
  const unique = [...new Set(weekdays ?? [])].toSorted((x, y) => x - y);
  if (unique.length === 0 || unique.length === 7) return "daily";
  return unique.join(",");
}

function canonicalScheduleTimeZone(schedule: ExtendedScheduledTaskSchedule): string | null {
  if (!("timeZone" in schedule) || typeof schedule.timeZone !== "string") return null;
  const trimmed = schedule.timeZone.trim();
  if (trimmed.length === 0) return null;
  return normalizeTimeZone(trimmed) ?? trimmed.toLowerCase();
}

function sameNumberSet(a: ReadonlySet<number>, b: ReadonlySet<number>): boolean {
  if (a.size !== b.size) return false;
  for (const value of a) {
    if (!b.has(value)) return false;
  }
  return true;
}

/** Semantic equality for schedules: true iff both fire at the same times. */
export function isSameSchedule(
  a: ExtendedScheduledTaskSchedule,
  b: ExtendedScheduledTaskSchedule,
): boolean {
  if (a.type === "interval") {
    return b.type === "interval" && a.everyMs === b.everyMs;
  }
  // Webhook tasks never have a next run, whatever their signature settings.
  if (a.type === "webhook") return b.type === "webhook";
  if (a.type === "cron") {
    if (b.type !== "cron") return false;
    if (canonicalScheduleTimeZone(a) !== canonicalScheduleTimeZone(b)) return false;
    const aParsed = parseCronExpression(a.expression);
    const bParsed = parseCronExpression(b.expression);
    if (aParsed === null || bParsed === null) return false;
    return (
      aParsed.dayOfMonthWildcard === bParsed.dayOfMonthWildcard &&
      aParsed.dayOfWeekWildcard === bParsed.dayOfWeekWildcard &&
      sameNumberSet(aParsed.minutes, bParsed.minutes) &&
      sameNumberSet(aParsed.hours, bParsed.hours) &&
      sameNumberSet(aParsed.daysOfMonth, bParsed.daysOfMonth) &&
      sameNumberSet(aParsed.months, bParsed.months) &&
      sameNumberSet(aParsed.daysOfWeek, bParsed.daysOfWeek)
    );
  }
  if (b.type !== "fixed_time") return false;
  if (canonicalScheduleTimeZone(a) !== canonicalScheduleTimeZone(b)) return false;
  // The contract accepts padded and unpadded hours ("9:00" and "09:00"), so
  // compare the parsed time — string equality would treat a format-only edit
  // as a schedule change and recompute the pending run.
  const aTime = parseTimeOfDay(a.timeOfDay);
  const bTime = parseTimeOfDay(b.timeOfDay);
  return (
    aTime !== null &&
    bTime !== null &&
    aTime.hour === bTime.hour &&
    aTime.minute === bTime.minute &&
    weekdayKey(a.weekdays) === weekdayKey(b.weekdays)
  );
}

/**
 * How late a fixed-time run may fire before it counts as missed. Covers poll
 * jitter and short sleeps, while a server booted hours after the slot skips
 * to the next occurrence instead of firing stale work at a random time.
 */
const MISSED_FIXED_TIME_GRACE_MS = 10 * MINUTE_MS;

/**
 * True when a due fixed-time or cron run was missed by more than the grace window and
 * should be rescheduled to its next occurrence instead of firing now.
 * Interval schedules are never considered missed: an overdue interval task
 * catching up with a single run is the desired behaviour.
 */
export function isMissedFixedTimeRun(
  schedule: ExtendedScheduledTaskSchedule,
  dueAt: DateTime.DateTime,
  now: DateTime.DateTime,
  _options?: ScheduleCalculationOptions,
): boolean {
  if (schedule.type !== "fixed_time" && schedule.type !== "cron") return false;
  return DateTime.toEpochMillis(now) - DateTime.toEpochMillis(dueAt) > MISSED_FIXED_TIME_GRACE_MS;
}

function describeSchedule(schedule: ExtendedScheduledTaskSchedule): string {
  if (schedule.type === "webhook") return "On webhook";
  if (schedule.type === "cron") return `Cron (${schedule.expression})`;
  if (schedule.type === "interval") {
    const minutes = schedule.everyMs / MINUTE_MS;
    if (Number.isInteger(minutes)) {
      return `Every ${minutes === 1 ? "minute" : `${minutes} minutes`}`;
    }
    return `Every ${Math.round(schedule.everyMs / 1000)} seconds`;
  }

  const weekdayCount = schedule.weekdays?.length ?? 0;
  const days =
    weekdayCount === 0
      ? "day"
      : weekdayCount === 5 && schedule.weekdays?.every((day) => day >= 1 && day <= 5)
        ? "weekday"
        : "selected day";
  return `At ${schedule.timeOfDay} every ${days}`;
}
