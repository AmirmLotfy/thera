import { createFileRoute } from "@tanstack/react-router";
import { adminDb, verifyIdToken } from "@/lib/firebase.server";
import { polarClient } from "@/lib/polar.server";
import { confirmBookingPayment } from "@/lib/booking/confirm.server";

type Body = { bookingId: string; checkoutId?: string };

/**
 * Called by /checkout/success after Polar redirects back. Asks Polar for the
 * checkout's real status and confirms the booking only if it succeeded — so
 * payments work even without a public webhook URL (e.g. on localhost).
 */
export const Route = createFileRoute("/api/polar/verify")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const decoded = await verifyIdToken(request);
        if (!decoded) return new Response("Unauthorized", { status: 401 });
        const db = adminDb();
        if (!db) return new Response("Firestore unavailable", { status: 500 });
        let body: Body;
        try { body = (await request.json()) as Body; } catch { return new Response("Bad JSON", { status: 400 }); }

        const ref = db.collection("bookings").doc(String(body.bookingId ?? ""));
        const snap = await ref.get();
        if (!snap.exists) return Response.json({ error: "booking-not-found" }, { status: 404 });
        const booking = snap.data()!;
        if (booking.patientUid !== decoded.uid) return Response.json({ error: "forbidden" }, { status: 403 });
        if (booking.status === "confirmed") return Response.json({ status: "confirmed", sessionId: booking.sessionId ?? null });

        const checkoutId = (booking.polarCheckoutId as string | undefined) ?? body.checkoutId;
        if (!checkoutId) return Response.json({ status: booking.status });
        if (body.checkoutId && booking.polarCheckoutId && body.checkoutId !== booking.polarCheckoutId) {
          return Response.json({ error: "checkout-mismatch" }, { status: 409 });
        }
        const polar = polarClient();
        if (!polar) return Response.json({ error: "polar_not_configured" }, { status: 501 });

        try {
          const checkout = await polar.checkouts.get({ id: checkoutId });
          if (checkout.metadata?.bookingId !== snap.id) return Response.json({ error: "checkout-mismatch" }, { status: 409 });
          if (checkout.status !== "succeeded") {
            return Response.json({ status: checkout.status === "failed" || checkout.status === "expired" ? "failed" : "processing", polarStatus: checkout.status });
          }
          const result = await confirmBookingPayment(db, ref, booking as never, decoded.uid, "polar");
          await db.collection("payments").doc(result.paymentId!).set({
            therapistId: booking.therapistId,
            polarCheckoutId: checkoutId,
            sandbox: process.env.POLAR_SERVER !== "production",
            chargedAmount: checkout.totalAmount ?? null,
            chargedCurrency: checkout.currency ?? null,
          }, { merge: true });
          return Response.json({ status: "confirmed", sessionId: result.sessionId });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error("[api/polar/verify]", msg);
          return Response.json({ error: "polar_failed" }, { status: 502 });
        }
      },
    },
  },
});
