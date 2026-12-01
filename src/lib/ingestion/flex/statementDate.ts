/**
 * Expected Flex statement date.
 *
 * IBKR publishes the completed NYSE session on the following morning. The
 * daily health check is scheduled at 15:47 UTC (10:47 ET in standard time,
 * 11:47 ET in daylight time), after that window. The date it requires is the
 * previous NYSE business day relative to the New York calendar date of the
 * 15:00 UTC checkpoint — not the UTC day the job happens to start.
 *
 * A run that GitHub starts after UTC midnight, including one that has already
 * crossed midnight in New York, keeps that same checkpoint until the next
 * 15:00 UTC. The answer does not flip at 00:00 UTC.
 */

/** First UTC hour at which the completed prior session is due. */
export const FLEX_STATEMENT_DUE_UTC_HOUR = 15;

const HOLIDAY_CACHE = new Map<number, ReadonlySet<string>>();

export function zonedIsoDate(instant: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(instant);
  const value = (type: Intl.DateTimeFormatPartTypes) => {
    const part = parts.find((item) => item.type === type);
    if (!part) {
      throw new Error(`Missing ${type} while formatting ${timeZone}`);
    }
    return part.value;
  };
  return `${value('year')}-${value('month')}-${value('day')}`;
}

function isoFromUtc(date: Date): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, '0');
  const day = String(date.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function shiftIsoDate(isoDate: string, days: number): string {
  const [year, month, day] = isoDate.split('-').map(Number);
  if (!year || !month || !day) {
    throw new Error(`Invalid ISO date: ${isoDate}`);
  }
  return isoFromUtc(new Date(Date.UTC(year, month - 1, day + days)));
}

/** Saturday → preceding Friday, Sunday → following Monday. Weekdays stay put. */
function observedFixedHoliday(year: number, monthIndex: number, day: number): string {
  const date = new Date(Date.UTC(year, monthIndex, day));
  const dow = date.getUTCDay();
  if (dow === 6) date.setUTCDate(date.getUTCDate() - 1);
  else if (dow === 0) date.setUTCDate(date.getUTCDate() + 1);
  return isoFromUtc(date);
}

function nthWeekday(year: number, monthIndex: number, weekday: number, n: number): string {
  const first = new Date(Date.UTC(year, monthIndex, 1));
  const delta = (weekday - first.getUTCDay() + 7) % 7;
  return isoFromUtc(new Date(Date.UTC(year, monthIndex, 1 + delta + (n - 1) * 7)));
}

function lastWeekday(year: number, monthIndex: number, weekday: number): string {
  const last = new Date(Date.UTC(year, monthIndex + 1, 0));
  const delta = (last.getUTCDay() - weekday + 7) % 7;
  return isoFromUtc(new Date(Date.UTC(year, monthIndex, last.getUTCDate() - delta)));
}

/** Anonymous Gregorian (Meeus/Jones/Butcher). Month is 1-based in the formula. */
function easterSundayUtc(year: number): Date {
  const a = year % 19;
  const b = Math.floor(year / 100);
  const c = year % 100;
  const d = Math.floor(b / 4);
  const e = b % 4;
  const f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4);
  const k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(year, month - 1, day));
}

function goodFriday(year: number): string {
  const easter = easterSundayUtc(year);
  easter.setUTCDate(easter.getUTCDate() - 2);
  return isoFromUtc(easter);
}

/**
 * Full-day NYSE closures for `year`. Early closes (Black Friday, Christmas
 * Eve, the day before Independence Day) stay open: they are trading days.
 * Unscheduled closures are not represented.
 */
export function nyseHolidays(year: number): ReadonlySet<string> {
  const cached = HOLIDAY_CACHE.get(year);
  if (cached) return cached;

  const dates = [
    observedFixedHoliday(year, 0, 1),
    nthWeekday(year, 0, 1, 3), // MLK Day
    nthWeekday(year, 1, 1, 3), // Washington's Birthday
    goodFriday(year),
    lastWeekday(year, 4, 1), // Memorial Day
    observedFixedHoliday(year, 6, 4),
    nthWeekday(year, 8, 1, 1), // Labor Day
    nthWeekday(year, 10, 4, 4), // Thanksgiving
    observedFixedHoliday(year, 11, 25),
  ];
  if (year >= 2022) {
    dates.push(observedFixedHoliday(year, 5, 19)); // Juneteenth
  }
  // Jan 1 on Saturday is observed the previous Friday, which is in `year - 1`
  // when this set is built for the new year. Attach it to the year it falls in.
  const nextNewYear = observedFixedHoliday(year + 1, 0, 1);
  if (nextNewYear.startsWith(`${year}-`)) dates.push(nextNewYear);

  const holidays = new Set(dates.filter((date) => date.startsWith(`${year}-`)));
  HOLIDAY_CACHE.set(year, holidays);
  return holidays;
}

export function isNyseHoliday(isoDate: string): boolean {
  const year = Number(isoDate.slice(0, 4));
  return nyseHolidays(year).has(isoDate);
}

export function isNyseBusinessDay(isoDate: string): boolean {
  const [year, month, day] = isoDate.split('-').map(Number);
  if (!year || !month || !day) return false;
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  if (dow === 0 || dow === 6) return false;
  return !isNyseHoliday(isoDate);
}

/** Strictly previous NYSE session. Weekends and full-day holidays are skipped. */
export function previousNyseBusinessDay(isoDate: string): string {
  let cursor = shiftIsoDate(isoDate, -1);
  for (let step = 0; step < 14; step += 1) {
    if (isNyseBusinessDay(cursor)) return cursor;
    cursor = shiftIsoDate(cursor, -1);
  }
  throw new Error(`No NYSE session within 14 days before ${isoDate}`);
}

/** Latest 15:00 UTC instant at or before `now`. */
export function flexStatementCheckpoint(now: Date): Date {
  const checkpoint = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    FLEX_STATEMENT_DUE_UTC_HOUR,
    0,
    0,
    0,
  ));
  if (now.getTime() < checkpoint.getTime()) {
    checkpoint.setUTCDate(checkpoint.getUTCDate() - 1);
  }
  return checkpoint;
}

export function expectedFlexStatementDate(now: Date): string {
  const checkpoint = flexStatementCheckpoint(now);
  const nyDate = zonedIsoDate(checkpoint, 'America/New_York');
  return previousNyseBusinessDay(nyDate);
}
