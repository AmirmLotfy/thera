import { createFileRoute } from "@tanstack/react-router";
import { Timestamp } from "firebase-admin/firestore";
import { adminDb, isAdminCaller, verifyIdToken } from "@/lib/firebase.server";
import { notificationPayload } from "@/lib/notifications/copy";

type Body = { paymentId: string; note?: string };

/**
 * Admin marks a payment refunded (completes a `refund_pending` refund, or
 * refunds a paid test-mode payment). In sandbox no money moves; for a real
 * provider the admin issues the refund in that provider's dashboard first.
 */
export const Route = createFileRoute("/api/admin/payments/refund")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const decoded = await verifyIdToken(request);
        if (!decoded) return new Response("Unauthorized", { status: 401 });
        if (!(await isAdminCaller(decoded))) return new Response("Forbidden", { status: 403 });
        const db = adminDb();
        if (!db) return new Response("Firestore unavailable", { status: 500 });
        let body: Body;
        try { body = (await request.json()) as Body; } catch { return new Response("Bad JSON", { status: 400 }); }

        const payRef = db.collection("payments").doc(String(body.paymentId ?? ""));
        const pay = await payRef.get();
        if (!pay.exists) return Response.json({ error: "not-found" }, { status: 404 });
        const p = pay.data()!;
        if (!["refund_pending", "paid"].includes(p.status)) return Response.json({ error: "not-refundable", status: p.status }, { status: 409 });

        const now = Timestamp.now();
        await db.runTransaction(async (tx) => {
          const bookingRef = p.bookingId ? db.collection("bookings").doc(p.bookingId) : null;
          const booking = bookingRef ? await tx.get(bookingRef) : null;
          tx.update(payRef, { status: "refunded", refundedAt: now, refundedBy: decoded.uid, refundNote: String(body.note ?? "").slice(0, 300) || null, updatedAt: now });
          if (bookingRef && booking?.exists) {
            const b = booking.data()!;
            const update: Record<string, unknown> = { refundStatus: "refunded", updatedAt: now };
            if (b.status === "cancelled") update.status = "refunded";
            tx.update(bookingRef, update);
          }
          if (p.uid) {
            tx.set(db.collection("notifications").doc(), { ...notificationPayload(p.uid, "payment.refunded"), bookingId: p.bookingId ?? null, createdAt: now });
          }
          tx.set(db.collection("adminLogs").doc(), {
            kind: "refund",
            payload: { action: "payment_refunded", paymentId: payRef.id, bookingId: p.bookingId ?? null, by: decoded.uid, provider: p.provider ?? null },
            at: now, createdAt: now,
          });
        });
        return Response.json({ ok: true });
      },
    },
  },
});
