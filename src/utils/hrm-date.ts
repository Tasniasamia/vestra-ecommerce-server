const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;

/** YYYY-MM-DD for a calendar date string (UTC-safe). */
export function formatDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function parseDateOnly(value: string): Date {
  return new Date(`${value.slice(0, 10)}T00:00:00.000Z`);
}

export function addDays(dateStr: string, days: number): string {
  const d = parseDateOnly(dateStr);
  d.setUTCDate(d.getUTCDate() + days);
  return formatDateOnly(d);
}

export function eachDate(start: string, end: string): string[] {
  const out: string[] = [];
  let cur = start.slice(0, 10);
  const last = end.slice(0, 10);
  let guard = 0;
  while (cur <= last && guard < 800) {
    out.push(cur);
    cur = addDays(cur, 1);
    guard += 1;
  }
  return out;
}

/** 0 = Sunday ... 6 = Saturday for a YYYY-MM-DD calendar date. */
export function weekdayOfDate(dateStr: string): number {
  return parseDateOnly(dateStr).getUTCDay();
}

/** Today's calendar date in Asia/Dhaka (UTC+6, no DST). */
export function todayDhaka(now = new Date()): string {
  return new Date(now.getTime() + DHAKA_OFFSET_MS).toISOString().slice(0, 10);
}

export function nowDhakaIso(now = new Date()): string {
  return new Date(now.getTime() + DHAKA_OFFSET_MS).toISOString();
}

/** Convert a timestamptz value into its Asia/Dhaka calendar date (YYYY-MM-DD). */
export function dhakaDateOfTimestamp(value: string | Date): string {
  const d = typeof value === "string" ? new Date(value) : value;
  return new Date(d.getTime() + DHAKA_OFFSET_MS).toISOString().slice(0, 10);
}

/** Build a timestamptz ISO string for a Dhaka local date + HH:MM(:SS). */
export function dhakaLocalToIso(dateStr: string, timeStr: string, addDay = false): string {
  const date = addDay ? addDays(dateStr, 1) : dateStr.slice(0, 10);
  const time = timeStr.length === 5 ? `${timeStr}:00` : timeStr.slice(0, 8);
  return `${date}T${time}+06:00`;
}

export function monthRange(year: number, month: number): { start: string; end: string; payDate: string } {
  const start = `${year}-${String(month).padStart(2, "0")}-01`;
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const end = `${year}-${String(month).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`;
  const nextYear = month === 12 ? year + 1 : year;
  const nextMonth = month === 12 ? 1 : month + 1;
  const payDate = `${nextYear}-${String(nextMonth).padStart(2, "0")}-07`;
  return { start, end, payDate };
}

export function formatTimeForDb(value: unknown): string {
  const s = String(value ?? "").trim();
  if (/^\d{2}:\d{2}$/.test(s)) return `${s}:00`;
  if (/^\d{2}:\d{2}:\d{2}$/.test(s)) return s;
  // Handle HH:MM AM/PM just in case
  const m = s.match(/^(\d{1,2}):(\d{2})\s*(AM|PM)?$/i);
  if (m) {
    let hour = Number(m[1]);
    if (m[3]?.toUpperCase() === "PM" && hour < 12) hour += 12;
    if (m[3]?.toUpperCase() === "AM" && hour === 12) hour = 0;
    return `${String(hour).padStart(2, "0")}:${m[2]}:00`;
  }
  return s;
}

export function minutesBetween(fromIso: string, toIso: string): number {
  return Math.max(0, Math.floor((new Date(toIso).getTime() - new Date(fromIso).getTime()) / 60000));
}
