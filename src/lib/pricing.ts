/**
 * Therapist pricing: a fixed price per session, or an hourly rate that is
 * prorated to the therapist's session length. All amounts are minor units.
 *
 * `pricePerSession` on the therapist doc is always the effective per-session
 * price (kept in sync on save), so listing, filtering and sorting keep
 * working; the server recomputes it at booking time from the source fields.
 */
import { priceLabel } from "@/lib/money";
import type { Locale } from "@/lib/types";

export type PricingMode = "per_session" | "hourly";

export type PricingFields = {
  pricingMode?: PricingMode | null;
  hourlyRate?: number | null;
  pricePerSession?: number | null;
  sessionMinutes?: number | null;
};

export const DEFAULT_SESSION_MINUTES = 50;

/** Prorated hourly price, rounded to a whole currency unit. */
export function hourlyToSession(hourlyRateMinor: number, minutes: number): number {
  return Math.round((hourlyRateMinor * minutes) / 60 / 100) * 100;
}

export function effectiveSessionPrice(t: PricingFields): number {
  const minutes = t.sessionMinutes && t.sessionMinutes > 0 ? t.sessionMinutes : DEFAULT_SESSION_MINUTES;
  if (t.pricingMode === "hourly" && t.hourlyRate && t.hourlyRate > 0) {
    return hourlyToSession(t.hourlyRate, minutes);
  }
  return Math.max(0, Math.round(t.pricePerSession ?? 0));
}

/** e.g. "E£750 / 50 min" plus, for hourly therapists, "E£900/hr". */
export function pricingLabels(t: PricingFields & { currency?: string | null }, locale: Locale) {
  const ar = locale === "ar";
  const currency = t.currency || "EGP";
  const minutes = t.sessionMinutes || DEFAULT_SESSION_MINUTES;
  const session = priceLabel(effectiveSessionPrice(t), currency, locale);
  const hourly = t.pricingMode === "hourly" && t.hourlyRate
    ? `${priceLabel(t.hourlyRate, currency, locale)}${ar ? " / ساعة" : "/hr"}`
    : null;
  return { session, minutes, hourly, perLabel: `${minutes} ${ar ? "دقيقة" : "min"}` };
}
