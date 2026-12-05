import { createFileRoute } from "@tanstack/react-router";
import { Timestamp } from "firebase-admin/firestore";
import { adminDb, verifyIdToken } from "@/lib/firebase.server";
import { confirmBookingPayment } from "@/lib/booking/confirm.server";
import { checkPayable, receiptNumber } from "@/lib/payments/booking-guard.server";
import { SCENARIOS, TEST_OTP, type CardScenario } from "@/lib/payments/test-cards";
import { rateLimit } from "@/lib/rate-limit.server";

type Body = {
  bookingId: string;
  scenario: CardScenario;
  brand?: "visa" | "mastercard";
  last4?: string;
  otp?: string;
};

const FAILURES: Partial<Record<CardScenario, string>> = {
  declined: "card_declined",
  insufficient_funds: "insufficient_funds",
  expired_card: "expired_card",
};

/**
 * Built-in test-mode card gateway. Simulates authorisation outcomes for the
 * published test cards and confirms the booking on success. No real money.
 */
export const Route = createFileRoute("/api/payments/sandbox")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        if (process.env.SANDBOX_PAYMENTS_ENABLED === "false") {
          return Response.json({ error: "sandbox_disabled" }, { status: 403 });
        }
        const decoded = await verifyIdToken(request);
        if (!decoded) return new Response("Unauthorized", { status: 401 });
        if (!rateLimit(`pay:${decoded.uid}`, 12, 60_000)) return Response.json({ error: "rate_limited" }, { status: 429 });
        const db = adminDb();
        if (!db) return new Response("Firestore unavailable", { status: 500 });

        let body: Body;
        try { body = (await request.json()) as Body; } catch { return new Response("Bad JSON", { status: 400 }); }
        if (!SCENARIOS.includes(body.scenario)) return Response.json({ error: "unknown_test_card" }, { status: 400 });

        const check = await checkPayable(db, body.bookingId, decoded.uid);
        if (!check.ok) return Response.json({ error: check.error }, { status: check.status });
        if (check.alreadyConfirmed) {
          return Response.json({ ok: true, alreadyConfirmed: true, sessionId: check.booking.sessionId ?? null });
        }

        // Simulated 3-D Secure challenge.
        if (body.scenario === "requires_3ds" && body.otp !== TEST_OTP) {
          return Response.json({ ok: false, requiresAction: "otp", error: body.otp ? "otp_incorrect" : "otp_required" }, { status: 402 });
        }

        const now = Timestamp.now();
        const last4 = /^\d{4}$/.test(body.last4 ?? "") ? body.last4! : null;
        const failure = FAILURES[body.scenario];
        if (failure) {
          await db.collection("paymentAttempts").add({
            bookingId: body.bookingId,
            uid: decoded.uid,
            provider: "sandbox",
            status: "failed",
            failureCode: failure,
            brand: body.brand ?? null,
            last4,
            amount: check.booking.amount ?? 0,
            currency: check.booking.currency ?? "EGP",
            createdAt: now,
          });
          return Response.json({ ok: false, error: failure }, { status: 402 });
        }

        const receipt = receiptNumber(body.bookingId);
        // Simulate network latency for a realistic demo.
        await new Promise((r) => setTimeout(r, 600));
        const paymentRef = db.collection("payments").doc();
        await paymentRef.set({
          id: paymentRef.id,
          bookingId: body.bookingId,
          uid: decoded.uid,
          therapistId: check.booking.therapistId,
          provider: "sandbox",
          sandbox: true,
          amount: check.booking.amount ?? 0,
          currency: check.booking.currency ?? "EGP",
          status: "pending",
          brand: body.brand ?? null,
          last4,
          receiptNumber: receipt,
          providerChargeId: `ch_test_${paymentRef.id.slice(0, 14)}`,
          createdAt: now,
        });
        await check.snap.ref.update({ paymentId: paymentRef.id, updatedAt: now });

        const result = await confirmBookingPayment(
          db,
          check.snap.ref,
          { ...check.booking, paymentId: paymentRef.id },
          decoded.uid,
          "sandbox",
        );
        return Response.json({ ok: true, receiptNumber: receipt, paymentId: paymentRef.id, sessionId: result.sessionId });
      },
    },
  },
});
