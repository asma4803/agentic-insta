/**
 * Posting slots in the page's time zone, built by code so the planner picks
 * real, future times instead of inventing dates.
 */

export interface PostingWindows {
  /** Local times ("HH:MM") to offer Monday to Friday. */
  weekday: string[];
  /** Local times ("HH:MM") to offer Saturday and Sunday. */
  weekend: string[];
}

/** General guidance for lifestyle/photography pages, used until the page has its own data. */
export const DEFAULT_POSTING_WINDOWS: PostingWindows = {
  weekday: ["13:00", "19:30"],
  weekend: ["11:00", "19:00"],
};

export interface Slot {
  /** Local "YYYY-MM-DDTHH:MM", stable and readable; the planner refers to slots by this. */
  id: string;
  /** ISO instant (UTC). */
  at: string;
  day: string;
  label: string;
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
    return true;
  } catch {
    return false;
  }
}

export function isValidLocalTime(value: string): boolean {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

export function isValidDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

/** Wall-clock parts of an instant in a time zone. */
function zonedParts(instant: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  }).formatToParts(instant);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return {
    year: get("year"),
    month: get("month"),
    day: get("day"),
    hour: get("hour"),
    minute: get("minute"),
    second: get("second"),
  };
}

function offsetMs(instant: Date, timeZone: string): number {
  const p = zonedParts(instant, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(instant.getTime() / 1000) * 1000;
}

/** The UTC instant for a local date and time in a time zone (two passes handle DST edges). */
export function localToUtc(day: string, time: string, timeZone: string): Date {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const [hh, mm] = time.split(":").map(Number) as [number, number];
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let result = guess - offsetMs(new Date(guess), timeZone);
  result = guess - offsetMs(new Date(result), timeZone);
  return new Date(result);
}

export function localDay(instant: Date, timeZone: string): string {
  const p = zonedParts(instant, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

export function localTime(instant: Date, timeZone: string): string {
  const p = zonedParts(instant, timeZone);
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

export function addDays(day: string, count: number): string {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  const date = new Date(Date.UTC(y, m - 1, d + count));
  return date.toISOString().slice(0, 10);
}

function weekdayIndex(day: string): number {
  const [y, m, d] = day.split("-").map(Number) as [number, number, number];
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function weekdayName(day: string): string {
  return WEEKDAYS[weekdayIndex(day)]!;
}

export function slotLabel(day: string, time: string): string {
  const [, m, d] = day.split("-").map(Number) as [number, number, number];
  const month = new Date(Date.UTC(2000, m - 1, 1)).toLocaleString("en-US", {
    month: "short",
    timeZone: "UTC",
  });
  return `${weekdayName(day)} ${d} ${month}, ${time}`;
}

/** Every offered slot between startDate and startDate + days, skipping anything less than an hour away. */
export function buildSlots(input: {
  startDate: string;
  days: number;
  timeZone: string;
  windows: PostingWindows;
  now?: Date;
}): Slot[] {
  const earliest = (input.now ?? new Date()).getTime() + 60 * 60 * 1000;
  const slots: Slot[] = [];
  for (let offset = 0; offset < input.days; offset += 1) {
    const day = addDays(input.startDate, offset);
    const weekend = [0, 6].includes(weekdayIndex(day));
    const times = [...new Set(weekend ? input.windows.weekend : input.windows.weekday)].sort();
    for (const time of times) {
      const at = localToUtc(day, time, input.timeZone);
      if (at.getTime() < earliest) continue;
      slots.push({ id: `${day}T${time}`, at: at.toISOString(), day, label: slotLabel(day, time) });
    }
  }
  return slots;
}
