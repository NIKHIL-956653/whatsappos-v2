import { type Database, brokerages, sql } from "@whatsappos/db";
import { type Logger, decryptSecretAllowLegacy, getEnv } from "@whatsappos/shared";
import { google } from "googleapis";

/**
 * Google Calendar OAuth + free/busy lookup for the brokerage's viewings
 * calendar. The brokerage admin authorizes once via /oauth/google/start;
 * we store the refresh token in `brokerages.google_oauth_refresh_token`
 * (AES-256-GCM encrypted at rest) and use it on every viewing booking to
 * compute real available slots.
 *
 * Encryption: tokens written by /oauth/google/callback are prefixed with
 * "v1:". Legacy rows from pilot-1 (pre-encryption) are decoded via
 * decryptSecretAllowLegacy() with a one-time warning so the calendar
 * keeps working until tools/encrypt-oauth-tokens.ts has been run.
 */

export const GOOGLE_OAUTH_SCOPE = "https://www.googleapis.com/auth/calendar.readonly";

function newOauthClient() {
  const env = getEnv();
  if (!env.GOOGLE_OAUTH_CLIENT_ID || !env.GOOGLE_OAUTH_CLIENT_SECRET) {
    throw new Error("GOOGLE_OAUTH_CLIENT_ID/SECRET not configured");
  }
  return new google.auth.OAuth2({
    clientId: env.GOOGLE_OAUTH_CLIENT_ID,
    clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET,
    redirectUri: env.GOOGLE_OAUTH_REDIRECT_URI,
  });
}

/**
 * URL to send the user to for authorization.
 * `access_type=offline` + `prompt=consent` are both required for Google to
 * return a refresh token. Without `prompt=consent`, repeat authorizers get
 * only an access token (and we lose the ability to refresh later).
 */
export function buildAuthUrl(state: string): string {
  return newOauthClient().generateAuthUrl({
    access_type: "offline",
    prompt: "consent",
    scope: [GOOGLE_OAUTH_SCOPE],
    state,
    include_granted_scopes: true,
  });
}

export async function exchangeCodeForTokens(
  code: string,
): Promise<{ refreshToken: string; accessToken: string | null; expiresAt: Date | null }> {
  const client = newOauthClient();
  const { tokens } = await client.getToken(code);
  if (!tokens.refresh_token) {
    throw new Error(
      "google did not return a refresh_token; user may have already authorized — revoke and retry with prompt=consent",
    );
  }
  return {
    refreshToken: tokens.refresh_token,
    accessToken: tokens.access_token ?? null,
    expiresAt: tokens.expiry_date ? new Date(tokens.expiry_date) : null,
  };
}

export interface FreeSlotsArgs {
  db: Database;
  brokerageId: string;
  /** Lookup window starts at this date (default: now). */
  fromDate?: Date;
  /** Number of calendar days to scan ahead (default 7). */
  daysAhead?: number;
  /** Slot length to propose to the lead (default 60 min). */
  slotMinutes?: number;
  /** Business-hours config (default: read from brokerages row). */
  businessHoursStart?: string; // "HH:MM"
  businessHoursEnd?: string;
  /** Days of week the brokerage is open (0=Sun..6=Sat). Default: from DB. */
  businessDays?: number[];
  /** ISO timezone (default: read from brokerages row). */
  timezone?: string;
  /** How many slots to return (default 3). */
  maxSlots?: number;
  log?: Logger;
}

export interface FreeSlot {
  startIso: string;
  endIso: string;
  /** "Sat 10 May at 11:00am" pre-formatted for the lead. */
  label: string;
}

/**
 * Returns the next `maxSlots` free slots of `slotMinutes` within business
 * hours, scanning `daysAhead` days from `fromDate`. Calls Google's freebusy
 * API once; computes the gaps locally.
 *
 * Caller must handle the case where the brokerage hasn't authorized yet
 * (returns { connected: false }).
 */
export async function getFreeSlots(
  args: FreeSlotsArgs,
): Promise<
  | { connected: true; slots: FreeSlot[] }
  | { connected: false; reason: "no_calendar" | "no_refresh_token" }
> {
  const rows = await args.db
    .select({
      googleCalendarId: brokerages.googleCalendarId,
      googleOauthRefreshToken: brokerages.googleOauthRefreshToken,
      businessHoursStart: brokerages.businessHoursStart,
      businessHoursEnd: brokerages.businessHoursEnd,
      businessDays: brokerages.businessDays,
      timezone: brokerages.timezone,
    })
    .from(brokerages)
    .where(sql`${brokerages.id} = ${args.brokerageId}`)
    .limit(1);
  const b = rows[0];
  if (!b?.googleCalendarId) return { connected: false, reason: "no_calendar" };
  if (!b.googleOauthRefreshToken) return { connected: false, reason: "no_refresh_token" };

  let refreshTokenPlain: string;
  try {
    const { value, wasLegacy } = decryptSecretAllowLegacy(b.googleOauthRefreshToken);
    refreshTokenPlain = value;
    if (wasLegacy) {
      args.log?.warn("google calendar: legacy plaintext refresh token in DB", {
        brokerage_id: args.brokerageId,
        remediation: "run tools/encrypt-oauth-tokens.ts to migrate the row",
      });
    }
  } catch (err) {
    args.log?.error("google calendar: refresh token decrypt failed", {
      brokerage_id: args.brokerageId,
      err: err instanceof Error ? err.message : String(err),
    });
    return { connected: false, reason: "no_refresh_token" };
  }

  const client = newOauthClient();
  client.setCredentials({ refresh_token: refreshTokenPlain });
  const calendar = google.calendar({ version: "v3", auth: client });

  const now = args.fromDate ?? new Date();
  const days = args.daysAhead ?? 7;
  const slotMinutes = args.slotMinutes ?? 60;
  const maxSlots = args.maxSlots ?? 3;
  const timezone = args.timezone ?? b.timezone ?? "Asia/Dubai";
  const startHHMM = (args.businessHoursStart ?? b.businessHoursStart ?? "10:00").slice(0, 5);
  const endHHMM = (args.businessHoursEnd ?? b.businessHoursEnd ?? "20:00").slice(0, 5);
  // Default Dubai working week: Sun (0), Mon, Tue, Wed, Thu, Sat (6) — Friday off.
  const businessDays = args.businessDays ?? b.businessDays ?? [0, 1, 2, 3, 4, 6];

  const timeMin = now.toISOString();
  const timeMax = new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();

  args.log?.info("google calendar freebusy query", {
    brokerage_id: args.brokerageId,
    calendar_id: b.googleCalendarId,
    time_min: timeMin,
    time_max: timeMax,
  });

  const fb = await calendar.freebusy.query({
    requestBody: {
      timeMin,
      timeMax,
      timeZone: timezone,
      items: [{ id: b.googleCalendarId }],
    },
  });
  const calData = fb.data.calendars?.[b.googleCalendarId];
  if (calData?.errors && calData.errors.length > 0) {
    throw new Error(
      `google freebusy returned errors: ${calData.errors.map((e) => e.reason).join(",")}`,
    );
  }
  const busyIntervals: Array<{ start: Date; end: Date }> = (calData?.busy ?? []).map((b) => ({
    start: new Date(b.start ?? ""),
    end: new Date(b.end ?? ""),
  }));

  return {
    connected: true,
    slots: computeFreeSlots({
      now,
      days,
      slotMinutes,
      maxSlots,
      timezone,
      startHHMM,
      endHHMM,
      businessDays,
      busyIntervals,
    }),
  };
}

interface ComputeArgs {
  now: Date;
  days: number;
  slotMinutes: number;
  maxSlots: number;
  timezone: string;
  startHHMM: string; // "HH:MM"
  endHHMM: string;
  /** 0=Sun..6=Sat. Days NOT in this array are skipped. */
  businessDays: number[];
  busyIntervals: Array<{ start: Date; end: Date }>;
}

/**
 * Walk hour-by-hour through business hours over the next N days, skipping
 * any slot that overlaps a busy interval. Returns the first `maxSlots`.
 */
export function computeFreeSlots(args: ComputeArgs): FreeSlot[] {
  const out: FreeSlot[] = [];
  const [startH = 10, startM = 0] = args.startHHMM.split(":").map(Number);
  const [endH = 20, endM = 0] = args.endHHMM.split(":").map(Number);

  for (let d = 0; d < args.days && out.length < args.maxSlots; d++) {
    const dayStart = new Date(args.now);
    dayStart.setDate(dayStart.getDate() + d);
    const localParts = formatDateInTz(dayStart, args.timezone);

    // Skip closed days (Friday in Dubai = day 5). Compute dayOfWeek in the
    // brokerage's local timezone, NOT the runtime timezone.
    const dayOfWeek = localDayOfWeek(localParts, args.timezone);
    if (!args.businessDays.includes(dayOfWeek)) continue;

    // Build a Date in the brokerage's local time at startH:startM.
    let cursor = parseLocalTime({
      y: localParts.y,
      mo: localParts.mo,
      d: localParts.d,
      h: startH,
      m: startM,
      tz: args.timezone,
    });
    const dayEnd = parseLocalTime({
      y: localParts.y,
      mo: localParts.mo,
      d: localParts.d,
      h: endH,
      m: endM,
      tz: args.timezone,
    });

    // Minimum lead time: don't propose slots that start within the next 4 hours
    // — agents need time to confirm and travel. Without this, the bot might
    // offer a viewing at 10am when it's already 8am Dubai time.
    const MIN_LEAD_TIME_MS = 4 * 60 * 60 * 1000;
    const earliestAcceptable = args.now.getTime() + MIN_LEAD_TIME_MS;

    while (
      cursor.getTime() + args.slotMinutes * 60 * 1000 <= dayEnd.getTime() &&
      out.length < args.maxSlots
    ) {
      const slotEnd = new Date(cursor.getTime() + args.slotMinutes * 60 * 1000);
      // Skip past slots, slots within minimum lead time, and slots overlapping busy intervals.
      if (cursor.getTime() < earliestAcceptable) {
        cursor = new Date(cursor.getTime() + args.slotMinutes * 60 * 1000);
        continue;
      }
      const overlaps = args.busyIntervals.some(
        (b) => cursor.getTime() < b.end.getTime() && slotEnd.getTime() > b.start.getTime(),
      );
      if (!overlaps) {
        out.push({
          startIso: cursor.toISOString(),
          endIso: slotEnd.toISOString(),
          label: formatLocalLabel(cursor, args.timezone),
        });
      }
      cursor = new Date(cursor.getTime() + args.slotMinutes * 60 * 1000);
    }
  }
  return out;
}

function formatDateInTz(d: Date, tz: string): { y: number; mo: number; d: number } {
  const fmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const parts = fmt.formatToParts(d);
  const y = Number(parts.find((p) => p.type === "year")?.value ?? "1970");
  const mo = Number(parts.find((p) => p.type === "month")?.value ?? "01");
  const da = Number(parts.find((p) => p.type === "day")?.value ?? "01");
  return { y, mo, d: da };
}

/**
 * Build a Date object representing y-mo-d h:m in the given timezone.
 * Approximates by computing the UTC offset for that date in that tz, then
 * subtracting it. Accurate enough for hour-aligned slot generation.
 */
function parseLocalTime(args: {
  y: number;
  mo: number;
  d: number;
  h: number;
  m: number;
  tz: string;
}): Date {
  // Build naive UTC date for the wall-clock time, then adjust by the tz offset.
  const utcGuess = new Date(Date.UTC(args.y, args.mo - 1, args.d, args.h, args.m, 0));
  const offsetMin = tzOffsetMinutes(utcGuess, args.tz);
  return new Date(utcGuess.getTime() - offsetMin * 60 * 1000);
}

/** 0=Sun..6=Sat for the given local y-mo-d in the given tz. */
function localDayOfWeek(parts: { y: number; mo: number; d: number }, tz: string): number {
  const localNoonUtc = parseLocalTime({ ...parts, h: 12, m: 0, tz });
  const fmt = new Intl.DateTimeFormat("en-US", { timeZone: tz, weekday: "short" });
  const wd = fmt.formatToParts(localNoonUtc).find((p) => p.type === "weekday")?.value ?? "Mon";
  const map: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  return map[wd] ?? 1;
}

function tzOffsetMinutes(d: Date, tz: string): number {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    timeZoneName: "shortOffset",
  });
  const parts = fmt.formatToParts(d);
  const tzPart = parts.find((p) => p.type === "timeZoneName")?.value ?? "GMT+0";
  const m = tzPart.match(/GMT([+-])(\d{1,2})(?::(\d{2}))?/);
  if (!m) return 0;
  const sign = m[1] === "-" ? -1 : 1;
  const h = Number(m[2] ?? "0");
  const mm = Number(m[3] ?? "0");
  return sign * (h * 60 + mm);
}

function formatLocalLabel(d: Date, tz: string): string {
  return d.toLocaleString("en-GB", {
    timeZone: tz,
    weekday: "short",
    day: "2-digit",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
  });
}
