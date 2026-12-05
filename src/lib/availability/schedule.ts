/**
 * Therapist weekly schedule → concrete availability slots.
 *
 * Pure, dependency-free helpers shared by the browser (editor preview) and
 * the server (slot generator). All slot times are stored as UTC ISO strings;
 * the weekly template is expressed in the therapist's own IANA timezone so a
 * "Sunday 09:00–13:00" schedule stays correct across DST changes and for
 * patients in other countries.
 */

export type TimeRange = { start: string; end: string }; // "HH:MM" 24h, local to schedule.timezone

/** Keys are JS weekday numbers as strings: "0" = Sunday … "6" = Saturday. */
export type WeeklyHours = Partial<Record<"0" | "1" | "2" | "3" | "4" | "5" | "6", TimeRange[]>>;

export type TherapistSchedule = {
  timezone: string;
  /** Length of one bookable slot, minutes (session + buffer). */
  slotMinutes: number;
  /** How far ahead slots are generated. */
  horizonDays: number;
  /** Minimum notice before a slot can be booked. */
  minNoticeHours: number;
  weekly: WeeklyHours;
  /** Local dates ("YYYY-MM-DD") with no availability (holidays, leave). */
  blockedDates?: string[];
  generatedThrough?: string | null;
  updatedAt?: string | null;
};

export const WEEKDAY_KEYS = ["0", "1", "2", "3", "4", "5", "6"] as const;
export type WeekdayKey = (typeof WEEKDAY_KEYS)[number];

/** Egypt-first ordering: week starts on Saturday in much of MENA, but we show Sat → Fri. */
export const WEEKDAY_ORDER: WeekdayKey[] = ["6", "0", "1", "2", "3", "4", "5"];

export const WEEKDAY_LABELS: Record<WeekdayKey, { en: string; ar: string; short: string; shortAr: string }> = {
  "0": { en: "Sunday", ar: "الأحد", short: "Sun", shortAr: "أحد" },
  "1": { en: "Monday", ar: "الإثنين", short: "Mon", shortAr: "إثنين" },
  "2": { en: "Tuesday", ar: "الثلاثاء", short: "Tue", shortAr: "ثلاثاء" },
  "3": { en: "Wednesday", ar: "الأربعاء", short: "Wed", shortAr: "أربعاء" },
  "4": { en: "Thursday", ar: "الخميس", short: "Thu", shortAr: "خميس" },
  "5": { en: "Friday", ar: "الجمعة", short: "Fri", shortAr: "جمعة" },
  "6": { en: "Saturday", ar: "السبت", short: "Sat", shortAr: "سبت" },
};

export const SLOT_MINUTE_OPTIONS = [30, 45, 60, 90] as const;
export const HORIZON_OPTIONS = [14, 28, 42, 56] as const;
export const NOTICE_OPTIONS = [0, 2, 12, 24, 48] as const;

export const COMMON_TIMEZONES = [
  "Africa/Cairo", "Asia/Riyadh", "Asia/Dubai", "Asia/Kuwait", "Asia/Qatar", "Asia/Amman",
  "Asia/Beirut", "Asia/Baghdad", "Africa/Casablanca", "Africa/Tunis", "Africa/Algiers",
  "Europe/London", "Europe/Berlin", "Europe/Paris", "America/New_York", "America/Chicago",
  "America/Los_Angeles", "Australia/Sydney",
];

export function defaultSchedule(timezone = "Africa/Cairo"): TherapistSchedule {
  // Sun–Thu, 10:00–14:00 and 17:00–21:00 — a typical Cairo clinic week.
  const workday: TimeRange[] = [{ start: "10:00", end: "14:00" }, { start: "17:00", end: "21:00" }];
  return {
    timezone,
    slotMinutes: 60,
    horizonDays: 28,
    minNoticeHours: 2,
    weekly: { "0": workday, "1": workday, "2": workday, "3": workday, "4": workday },
    blockedDates: [],
  };
}

const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function toMinutes(hhmm: string): number {
  const m = HHMM.exec(hhmm);
  if (!m) return NaN;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function isValidTimezone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Validate + normalise a schedule coming from a client. Throws on bad input. */
export function normalizeSchedule(input: unknown): TherapistSchedule {
  const s = (input ?? {}) as Partial<TherapistSchedule>;
  const timezone = typeof s.timezone === "string" && isValidTimezone(s.timezone) ? s.timezone : "Africa/Cairo";
  const slotMinutes = SLOT_MINUTE_OPTIONS.includes(Number(s.slotMinutes) as 60) ? Number(s.slotMinutes) : 60;
  const horizonDays = Math.min(90, Math.max(7, Number(s.horizonDays) || 28));
  const minNoticeHours = Math.min(168, Math.max(0, Number(s.minNoticeHours) || 0));
  const weekly: WeeklyHours = {};
  for (const k of WEEKDAY_KEYS) {
    const ranges = Array.isArray(s.weekly?.[k]) ? s.weekly![k]! : [];
    const clean = ranges
      .filter((r) => r && HHMM.test(r.start) && HHMM.test(r.end) && toMinutes(r.end) > toMinutes(r.start))
      .map((r) => ({ start: r.start, end: r.end }))
      .sort((a, b) => toMinutes(a.start) - toMinutes(b.start))
      .slice(0, 6);
    // Reject overlapping ranges.
    for (let i = 1; i < clean.length; i++) {
      if (toMinutes(clean[i].start) < toMinutes(clean[i - 1].end)) {
        throw new Error(`overlapping-ranges:${k}`);
      }
    }
    if (clean.length) weekly[k] = clean;
  }
  const blockedDates = Array.isArray(s.blockedDates)
    ? Array.from(new Set(s.blockedDates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(String(d))))).sort().slice(0, 120)
    : [];
  return { timezone, slotMinutes, horizonDays, minNoticeHours, weekly, blockedDates };
}

// ─── Timezone math (no external deps) ──────────────────────────────────────

const dtfCache = new Map<string, Intl.DateTimeFormat>();
function dtf(tz: string) {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz, hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", weekday: "short",
    });
    dtfCache.set(tz, f);
  }
  return f;
}

const WD: Record<string, WeekdayKey> = { Sun: "0", Mon: "1", Tue: "2", Wed: "3", Thu: "4", Fri: "5", Sat: "6" };

export function zonedParts(date: Date, tz: string) {
  const parts: Record<string, string> = {};
  for (const p of dtf(tz).formatToParts(date)) parts[p.type] = p.value;
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WD[parts.weekday] ?? "0",
    ymd: `${parts.year}-${parts.month}-${parts.day}`,
  };
}

function offsetMinutes(date: Date, tz: string): number {
  const p = zonedParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return Math.round((asUtc - date.getTime()) / 60000);
}

/** Wall-clock time in `tz` → the UTC instant it represents. */
export function zonedTimeToUtc(year: number, month: number, day: number, minutesOfDay: number, tz: string): Date {
  const guess = Date.UTC(year, month - 1, day, 0, minutesOfDay);
  const off1 = offsetMinutes(new Date(guess), tz);
  let ts = guess - off1 * 60000;
  const off2 = offsetMinutes(new Date(ts), tz);
  if (off2 !== off1) ts = guess - off2 * 60000;
  return new Date(ts);
}

export type PlannedSlot = { startsAt: string; endsAt: string; localDate: string };

/**
 * Expand the weekly template into concrete UTC slots between
 * `now + minNotice` and `now + horizonDays`.
 */
export function expandSchedule(schedule: TherapistSchedule, now = new Date()): PlannedSlot[] {
  const tz = schedule.timezone;
  const earliest = now.getTime() + schedule.minNoticeHours * 3600_000;
  const latest = now.getTime() + schedule.horizonDays * 86400_000;
  const blocked = new Set(schedule.blockedDates ?? []);
  const out: PlannedSlot[] = [];
  const seen = new Set<string>();

  // Walk calendar days in the therapist's timezone, anchored at local noon.
  const today = zonedParts(now, tz);
  for (let i = 0; i <= schedule.horizonDays + 1; i++) {
    const anchor = zonedTimeToUtc(today.year, today.month, today.day, 12 * 60, tz);
    const dayDate = new Date(anchor.getTime() + i * 86400_000);
    const p = zonedParts(dayDate, tz);
    if (blocked.has(p.ymd)) continue;
    const ranges = schedule.weekly[p.weekday] ?? [];
    for (const r of ranges) {
      const startMin = toMinutes(r.start);
      const endMin = toMinutes(r.end);
      for (let m = startMin; m + schedule.slotMinutes <= endMin; m += schedule.slotMinutes) {
        const start = zonedTimeToUtc(p.year, p.month, p.day, m, tz);
        const t = start.getTime();
        if (t < earliest || t > latest) continue;
        const iso = start.toISOString();
        if (seen.has(iso)) continue;
        seen.add(iso);
        out.push({
          startsAt: iso,
          endsAt: new Date(t + schedule.slotMinutes * 60000).toISOString(),
          localDate: p.ymd,
        });
      }
    }
  }
  return out.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
}

/** Deterministic slot document id (kept compatible with the original grid). */
export function slotDocId(therapistId: string, startsAtIso: string): string {
  return `${therapistId}-${startsAtIso}`;
}

/** Firestore Timestamp | ISO string | Date → ISO string (or null). */
export function toIso(value: unknown): string | null {
  if (!value) return null;
  if (typeof value === "string") return value;
  if (value instanceof Date) return value.toISOString();
  const v = value as { toDate?: () => Date; seconds?: number; _seconds?: number };
  if (typeof v.toDate === "function") return v.toDate().toISOString();
  const secs = v.seconds ?? v._seconds;
  if (typeof secs === "number") return new Date(secs * 1000).toISOString();
  return null;
}

export function weeklyHoursPerWeek(weekly: WeeklyHours): number {
  let mins = 0;
  for (const k of WEEKDAY_KEYS) for (const r of weekly[k] ?? []) mins += toMinutes(r.end) - toMinutes(r.start);
  return Math.round((mins / 60) * 10) / 10;
}
