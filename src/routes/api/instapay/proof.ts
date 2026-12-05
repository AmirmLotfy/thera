import { createFileRoute } from "@tanstack/react-router";
import { Timestamp } from "firebase-admin/firestore";
import { adminDb, verifyIdToken } from "@/lib/firebase.server";
import { checkPayable } from "@/lib/payments/booking-guard.server";
import { notificationPayload } from "@/lib/notifications/copy";
import { rateLimit } from "@/lib/rate-limit.server";

type Body = { bookingId: string; fileUrl?: string; uploadId?: string; reference?: string; note?: string };

/**
 * Patient submits an InstaPay transfer screenshot. The booking moves to
 * `awaiting_verification` (slot stays held) and the therapist is notified to
 * approve or reject it from their dashboard (/api/admin/instapay/verify).
 */
export const Route = createFileRoute("/api/instapay/proof")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const decoded = await verifyIdToken(request);
        if (!decoded) return new Response("Unauthorized", { status: 401 });
        if (!rateLimit(`proof:${decoded.uid}`, 6, 60_000)) return Response.json({ error: "rate_limited" }, { status: 429 });
        let body: Body;
        try { body = (await request.json()) as Body; } catch { return new Response("Bad JSON", { status: 400 }); }
        const db = adminDb();
        if (!db) return new Response("Firestore unavailable", { status: 500 });

        const fileUrl = typeof body.fileUrl === "string" && /^(\/api\/uploads\/|https:\/\/)/.test(body.fileUrl) ? body.fileUrl : null;
        const reference = String(body.reference ?? "").trim().slice(0, 80) || null;
        if (!fileUrl && !reference) return Response.json({ error: "proof-required" }, { status: 400 });

        const check = await checkPayable(db, body.bookingId, decoded.uid);
        if (!check.ok) return Response.json({ error: check.error }, { status: check.status });
        if (check.alreadyConfirmed) return Response.json({ ok: true, confirmed: true });

        const booking = check.booking;
        const now = Timestamp.now();
        const proofRef = db.collection("paymentProofs").doc();
        const paymentRef = db.collection("payments").doc();

        await db.runTransaction(async (tx) => {
          tx.set(proofRef, {
            id: proofRef.id,
            bookingId: body.bookingId,
            therapistId: booking.therapistId,
            patientUid: decoded.uid,
            uid: decoded.uid,
            fileUrl,
            uploadId: body.uploadId ?? null,
            reference,
            note: String(body.note ?? "").slice(0, 500) || null,
            amount: booking.amount ?? 0,
            currency: booking.currency ?? "EGP",
            startsAt: booking.startsAt ?? null,
            status: "pending_review",
            createdAt: now,
          });
          tx.set(paymentRef, {
            id: paymentRef.id,
            bookingId: body.bookingId,
            uid: decoded.uid,
            therapistId: booking.therapistId,
            provider: "instapay",
            amount: booking.amount ?? 0,
            currency: booking.currency ?? "EGP",
            status: "pending",
            proofId: proofRef.id,
            createdAt: now,
          });
          tx.update(check.snap.ref, {
            status: "awaiting_verification",
            paymentProvider: "instapay",
            paymentId: paymentRef.id,
            proofId: proofRef.id,
            updatedAt: now,
          });
          tx.set(db.collection("notifications").doc(), {
            ...notificationPayload(booking.therapistId, "instapay.proof_received"),
            bookingId: body.bookingId,
            createdAt: now,
          });
        });

        return Response.json({ ok: true, proofId: proofRef.id, status: "awaiting_verification" });
      },
    },
  },
});
