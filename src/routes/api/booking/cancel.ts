import { createFileRoute } from "@tanstack/react-router";
import { Timestamp } from "firebase-admin/firestore";
import { adminDb, isAdminCaller, verifyIdToken } from "@/lib/firebase.server";
import { notificationPayload } from "@/lib/notifications/copy";
import { toIso } from "@/lib/availability/schedule";

type Body = { bookingId: string; reason?: string; preview?: boolean };

/** Patients get a full refund when cancelling at least this long before the session. */
const FREE_CANCEL_HOURS = 24;

/**
 * Cancel a booking and apply the refund policy:
 *  - therapist or admin cancels → full refund
 *  - patient cancels ≥ 24h before → full refund
 *  - patient cancels < 24h before → no refund
 * Test-mode payments (sandbox card, mock) are refunded instantly; Polar and
 * InstaPay refunds are marked `refund_pending` for an admin to complete.
 * `preview: true` returns the outcome without changing anything.
 */
export const Route = createFileRoute("/api/booking/cancel")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const decoded = await verifyIdToken(request);
        if (!decoded) return new Response("Unauthorized", { status: 401 });
        const db = adminDb();
        if (!db) return new Response("Firestore unavailable", { status: 500 });

        let body: Body;
        try { body = (await request.json()) as Body; } catch { return new Response("Bad JSON", { status: 400 }); }
        const { bookingId } = body ?? {};
        const reason = String(body?.reason ?? "").slice(0, 300) || null;
        if (!bookingId) return new Response("bookingId required", { status: 400 });

        const bookingRef = db.collection("bookings").doc(bookingId);
        const snap = await bookingRef.get();
        if (!snap.exists) return new Response("Booking not found", { status: 404 });
        const booking = snap.data()!;

        const isPatient = booking.patientUid === decoded.uid;
        const isTherapist = booking.therapistId === decoded.uid;
        const isAdmin = !isPatient && !isTherapist ? await isAdminCaller(decoded) : false;
        if (!isPatient && !isTherapist && !isAdmin) return new Response("Forbidden", { status: 403 });

        const cancellable = ["pending_payment", "awaiting_verification", "confirmed"];
        if (!cancellable.includes(booking.status)) {
          return Response.json({ error: "not-cancellable", status: booking.status }, { status: 409 });
        }

        const startsIso = toIso(booking.startsAt);
        const hoursBefore = startsIso ? (new Date(startsIso).getTime() - Date.now()) / 3600_000 : Infinity;
        const paid = booking.status === "confirmed" || booking.status === "awaiting_verification";
        const refundEligible = paid && (!isPatient || hoursBefore >= FREE_CANCEL_HOURS || booking.status === "awaiting_verification");
        const provider = (booking.paymentProvider as string | undefined) ?? null;
        const instantRefund = provider === "sandbox" || provider === "mock";
        const refundStatus = !paid ? null : refundEligible ? (instantRefund ? "refunded" : "refund_pending") : "no_refund";

        if (body.preview) {
          return Response.json({ refundEligible, refundStatus, hoursBefore: Number.isFinite(hoursBefore) ? Math.round(hoursBefore) : null, freeCancelHours: FREE_CANCEL_HOURS });
        }

        const now = Timestamp.now();
        const cancelledBy = isPatient ? "patient" : isTherapist ? "therapist" : "admin";
        await db.runTransaction(async (tx) => {
          const sessionRef = booking.sessionId ? db.collection("sessions").doc(booking.sessionId) : null;
          const sessionSnap = sessionRef ? await tx.get(sessionRef) : null;

          tx.update(bookingRef, {
            status: refundStatus === "refunded" ? "refunded" : "cancelled",
            cancellationReason: reason ?? "user_requested",
            cancelledBy,
            cancelledByUid: decoded.uid,
            cancelledAt: now,
            refundStatus,
            updatedAt: now,
          });

          if (booking.slotId) {
            tx.update(db.collection("availabilitySlots").doc(booking.slotId), {
              status: "open",
              bookingId: null,
              lockedBy: null,
              lockedAt: null,
              updatedAt: now.toDate().toISOString(),
            });
          }
          if (sessionRef && sessionSnap?.exists) {
            tx.update(sessionRef, { status: "cancelled", updatedAt: now });
          }
          if (booking.paymentId && paid) {
            tx.set(db.collection("payments").doc(booking.paymentId), {
              status: refundStatus === "refunded" ? "refunded" : refundStatus === "refund_pending" ? "refund_pending" : "paid",
              refundedAt: refundStatus === "refunded" ? now : null,
              refundAmount: refundEligible ? booking.amount ?? 0 : 0,
              updatedAt: now,
            }, { merge: true });
          }
          if (booking.proofId && booking.status === "awaiting_verification") {
            tx.set(db.collection("paymentProofs").doc(booking.proofId), { status: "withdrawn", updatedAt: now }, { merge: true });
          }

          const notify = (uid: string, kind: "booking.cancelled" | "payment.refunded") =>
            tx.set(db.collection("notifications").doc(), { ...notificationPayload(uid, kind), bookingId, createdAt: now });
          if (!isPatient) notify(booking.patientUid, "booking.cancelled");
          if (!isTherapist && booking.therapistId) notify(booking.therapistId, "booking.cancelled");
          if (refundStatus === "refunded") notify(booking.patientUid, "payment.refunded");

          tx.set(db.collection("adminLogs").doc(), {
            kind: refundStatus === "refunded" || refundStatus === "refund_pending" ? "refund" : "system",
            payload: { action: "booking_cancelled", bookingId, by: decoded.uid, cancelledBy, reason, refundStatus, provider },
            at: now, createdAt: now,
          });
        });

        return Response.json({ ok: true, refundStatus });
      },
    },
  },
});
