/// <reference types="node" />
import { Polar } from "@polar-sh/sdk";
import type { Firestore } from "firebase-admin/firestore";

/**
 * Polar.sh card payments.
 *
 * Defaults to Polar's SANDBOX environment (https://sandbox.polar.sh) — test
 * cards only, no real money. Set POLAR_SERVER=production only for a real
 * launch.
 *
 * Minimal setup: POLAR_ACCESS_TOKEN (an organization access token created
 * in the sandbox dashboard). POLAR_PRODUCT_ID is optional — a "Therapy
 * session" product is created automatically on first use.
 */
export function polarMode(): "sandbox" | "production" {
  return process.env.POLAR_SERVER === "production" ? "production" : "sandbox";
}

export function polarClient(): Polar | null {
  const token = process.env.POLAR_ACCESS_TOKEN?.trim();
  if (!token) return null;
  return new Polar({ accessToken: token, server: polarMode() });
}

export function polarConfigured(): boolean {
  if (process.env.POLAR_PAYMENTS_ENABLED === "false") return false;
  return Boolean(process.env.POLAR_ACCESS_TOKEN?.trim());
}

export function siteUrl(request?: Request): string {
  if (request) {
    try {
      const u = new URL(request.url);
      const proto = request.headers.get("x-forwarded-proto") ?? u.protocol.replace(":", "");
      const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? u.host;
      if (host) return `${proto}://${host}`;
    } catch { /* fall through */ }
  }
  return (process.env.PUBLIC_SITE_URL ?? process.env.VITE_PUBLIC_SITE_URL ?? "http://localhost:3000").replace(/\/$/, "");
}

const SUPPORTED = new Set(["usd", "eur", "gbp", "sar", "aed"]);

/**
 * Polar doesn't support EGP. Convert to USD with a configurable rate
 * (POLAR_EGP_PER_USD, default 50) — fine for a sandbox demo.
 * Amounts are minor units (piastres / cents) on both sides.
 */
export function polarAmount(amountMinor: number, currency: string): { amount: number; currency: string; converted: boolean } {
  const cur = currency.toLowerCase();
  if (SUPPORTED.has(cur)) return { amount: Math.max(50, Math.round(amountMinor)), currency: cur, converted: false };
  const rate = Number(process.env.POLAR_EGP_PER_USD) > 0 ? Number(process.env.POLAR_EGP_PER_USD) : 50;
  return { amount: Math.max(50, Math.round(amountMinor / rate)), currency: "usd", converted: true };
}

/** Find or create the catalog product checkouts are attached to (cached in Firestore). */
export async function ensurePolarProduct(polar: Polar, db: Firestore | null): Promise<string> {
  if (process.env.POLAR_PRODUCT_ID?.trim()) return process.env.POLAR_PRODUCT_ID.trim();
  const cacheRef = db?.collection("config").doc(`polar_${polarMode()}`);
  const cached = cacheRef ? (await cacheRef.get()).data()?.productId : null;
  if (cached) return cached as string;

  const name = "Thera therapy session";
  const list = await polar.products.list({ query: name, isArchived: false, limit: 10 });
  const existing = list.result.items.find((p) => p.name === name);
  const productId = existing?.id ?? (await polar.products.create({
    name,
    description: "One online therapy session booked on Thera.",
    prices: [{ amountType: "fixed", priceAmount: 2000, priceCurrency: "usd" }],
  })).id;
  if (cacheRef) await cacheRef.set({ productId, updatedAt: new Date() }, { merge: true });
  return productId;
}
