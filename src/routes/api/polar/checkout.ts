import { createFileRoute } from "@tanstack/react-router";
import { Timestamp } from "firebase-admin/firestore";
import { adminDb, verifyIdToken } from "@/lib/firebase.server";
import { ensurePolarProduct, polarAmount, polarClient, polarConfigured, polarMode, siteUrl } from "@/lib/polar.server";
import { checkPayable } from "@/lib/payments/booking-guard.server";
import { rateLimit } from "@/lib/rate-limit.server";

type Body = { bookingId: string };

/**
 * GET  → which card options are available (built-in test cards always; Polar
 *        sandbox when POLAR_ACCESS_TOKEN is set).
 * POST → create a Polar hosted checkout for the booking and return its URL.
 *        The booking is confirmed by /api/polar/verify on return (and by the
 *        webhook, when configured) — never before Polar reports success.
 */
export const Route = createFileRoute("/api/polar/checkout")({
  server: {
    handlers: {
      GET: async () => {
        return Response.json({
          enabled: true,
          sandboxCards: process.env.SANDBOX_PAYMENTS_ENABLED !== "false",
          polar: polarConfigured(),
          polarMode: polarMode(),
        });
      },
      POST: async ({ request }) => {
        const decoded = await verifyIdToken(request);
        if (!decoded) return new Response("Unauthorized", { status: 401 });
        if (!rateLimit(`polar:${decoded.uid}`, 6, 60_000)) return Response.json({ error: "rate_limited" }, { status: 429 });
        const polar = polarClient();
        if (!polar || !polarConfigured()) return Response.json({ error: "polar_not_configured" }, { status: 501 });
        const db = adminDb();
        if (!db) return new Response("Firestore unavailable", { status: 500 });

        let body: Body;
        try { body = (await request.json()) as Body; } catch { return new Response("Bad JSON", { status: 400 }); }

        const check = await checkPayable(db, body.bookingId, decoded.uid);
        if (!check.ok) return Response.json({ error: check.error }, { status: check.status });
        const origin = siteUrl(request);
        if (check.alreadyConfirmed) {
          return Response.json({ checkoutUrl: `${origin}/checkout/success?bookingId=${body.bookingId}`, alreadyConfirmed: true });
        }

        try {
          const productId = await ensurePolarProduct(polar, db);
          const price = polarAmount(Number(check.booking.amount ?? 0), String(check.booking.currency ?? "EGP"));
          const checkout = await polar.checkouts.create({
            products: [productId],
            prices: {
              [productId]: [{ amountType: "fixed", priceAmount: price.amount, priceCurrency: price.currency as "usd" }],
            },
            metadata: { bookingId: body.bookingId, uid: decoded.uid },
            externalCustomerId: decoded.uid,
            customerEmail: decoded.email ?? undefined,
            successUrl: `${origin}/checkout/success?bookingId=${body.bookingId}&checkout_id={CHECKOUT_ID}`,
            returnUrl: `${origin}/checkout/${body.bookingId}`,
          });
          await check.snap.ref.update({
            polarCheckoutId: checkout.id,
            polarMode: polarMode(),
            updatedAt: Timestamp.now(),
          });
          return Response.json({
            checkoutUrl: checkout.url,
            checkoutId: checkout.id,
            mode: polarMode(),
            charged: { amount: price.amount, currency: price.currency, converted: price.converted },
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error("[api/polar/checkout]", msg);
          return Response.json({ error: "polar_failed", detail: msg.slice(0, 300) }, { status: 502 });
        }
      },
    },
  },
});
