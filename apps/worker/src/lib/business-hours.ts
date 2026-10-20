/**
 * Business-hours arithmetic in a given IANA timezone. Used by request_viewing
 * (reject outside-hours times) and the after-hours stamp in post-checks.
 *
 * Pilot 1 keeps it simple: a single (start, end) HH:MM:SS window applies on
 * any day in the brokerage's business_days array. No splits, no holidays.
 * Holidays are deferred to pilot 2+ via the daily_reports.is_holiday flag.
 */

export interface BusinessHoursConfig {
  /** "10:00:00" or "10:00" (HH:MM[:SS]). */
  startHHMM: string;
  /** "20:00:00" or "20:00". */
  endHHMM: string;
  /** Day-of-week numbers per Postgres' DOW: 0=Sun..6=Sat. */
  daysOfWeek: number[];
  /** IANA timezone, e.g. 'Asia/Dubai'. */
  timezone: string;
}

interface LocalParts {
  year: number;
  month: number;
  day: number;
  weekday: number;
  hour: number;
  minute: number;
}

function localParts(d: Date, timezone: string): LocalParts {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: timezone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(d);
  const get = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  const weekdayShort = get("weekday");
  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  return {
    year: Number(get("year")),
    month: Number(get("month")),
    day: Number(get("day")),
    weekday: weekdayMap[weekdayShort] ?? 0,
    hour: Number(get("hour")),
    minute: Number(get("minute")),
  };
}

function hhmmToMinutes(hhmm: string): number {
  const parts = hhmm.split(":");
  const hh = Number(parts[0] ?? "0");
  const mm = Number(parts[1] ?? "0");
  return hh * 60 + mm;
}

export function isWithinBusinessHours(d: Date, cfg: BusinessHoursConfig): boolean {
  const parts = localParts(d, cfg.timezone);
  if (!cfg.daysOfWeek.includes(parts.weekday)) return false;
  const minutes = parts.hour * 60 + parts.minute;
  return minutes >= hhmmToMinutes(cfg.startHHMM) && minutes <= hhmmToMinutes(cfg.endHHMM);
}

/**
 * Returns up to `count` ISO timestamps for valid 30-minute viewing slots
 * starting from `from`. Used to suggest alternatives when the lead requests
 * an outside-hours time.
 */
export function nextBusinessSlots(
  from: Date,
  cfg: BusinessHoursConfig,
  count = 3,
  stepMinutes = 30,
): string[] {
  const out: string[] = [];
  const cursor = new Date(from.getTime());
  const startMin = hhmmToMinutes(cfg.startHHMM);
  const endMin = hhmmToMinutes(cfg.endHHMM);

  // Round forward to the next stepMinute boundary.
  cursor.setUTCSeconds(0, 0);
  const carry = cursor.getUTCMinutes() % stepMinutes;
  if (carry !== 0) cursor.setUTCMinutes(cursor.getUTCMinutes() + (stepMinutes - carry));

  // Cap the loop so we never spin more than 14 days forward.
  const guardEnd = from.getTime() + 14 * 24 * 60 * 60 * 1000;
  while (out.length < count && cursor.getTime() <= guardEnd) {
    const parts = localParts(cursor, cfg.timezone);
    const localMin = parts.hour * 60 + parts.minute;
    if (cfg.daysOfWeek.includes(parts.weekday) && localMin >= startMin && localMin <= endMin) {
      out.push(cursor.toISOString());
    }
    cursor.setUTCMinutes(cursor.getUTCMinutes() + stepMinutes);
  }
  return out;
}
