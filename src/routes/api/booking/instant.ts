import { createFileRoute } from "@tanstack/react-router";
import { effectiveSessionPrice } from "@/lib/pricing";
import { adminDb, verifyIdToken } from "@/lib/firebase.server";
import { Timestamp } from "firebase-admin/firestore";

type InstantRequest = {
  therapistId: string;
  childId?: string;
  notes?: string;
};

export const Route = createFileRoute("/api/booking/instant")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const decoded = await verifyIdToken(request);
        if (!decoded) return new Response("Unauthorized", { status: 401 });
        const uid = decoded.uid;
        const db = adminDb();
        if (!db) return new Response("Firestore unavailable", { status: 500 });

        let body: InstantRequest;
        try {
          body = (await request.json()) as InstantRequest;
        } catch {
          return new Response("Bad JSON", { status: 400 });
        }

        const { therapistId, childId, notes } = body ?? {};
        if (!therapistId) {
          return new Response("therapistId is required", { status: 400 });
        }

        // 1. Check child permission if provided
        let childName: string | null = null;
        if (childId) {
          const childSnap = await db.collection("children").doc(childId).get();
          if (!childSnap.exists || childSnap.data()?.parentUid !== uid) {
            return Response.json({ error: "invalid-child" }, { status: 400 });
          }
          childName = childSnap.data()?.name ?? null;
        }

        const therapistRef = db.collection("therapists").doc(therapistId);
        const bookingRef = db.collection("bookings").doc();

        try {
          const therapistSnap = await therapistRef.get();
          if (!therapistSnap.exists) {
            return Response.json({ error: "therapist-not-found" }, { status: 404 });
          }

          const therapist = therapistSnap.data()!;
          if (therapist.approved !== true) {
            return Response.json({ error: "therapist-not-approved" }, { status: 400 });
          }

          if (therapist.availableNow !== true) {
            return Response.json({ error: "therapist-offline" }, { status: 409 });
          }

          if (therapistId === uid) {
            return Response.json({ error: "cannot-book-self" }, { status: 400 });
          }

          const now = Timestamp.now();
          const durationMinutes = therapist.sessionMinutes ?? 50;
          // Store ISO strings like scheduled bookings so sorting/display stay consistent.
          const startsAt = new Date().toISOString();
          const endsAt = new Date(Date.now() + durationMinutes * 60 * 1000).toISOString();

          const bookingData = {
            slotId: null, // Bypasses slots query because it is an instant session
            therapistId,
            patientUid: uid,
            childId: childId ?? null,
            childName,
            status: "pending_payment",
            amount: effectiveSessionPrice(therapist),
            currency: therapist.currency ?? "EGP",
            notes: notes ?? null,
            sessionId: null,
            paymentId: null,
            paymentProvider: null,
            startsAt,
            endsAt,
            therapistName: therapist.displayName ?? null,
            createdAt: now,
            updatedAt: now,
            isInstant: true,
          };

          // The patient pays first (sandbox card / Polar / InstaPay); the
          // session room is created when payment is confirmed.
          await bookingRef.set(bookingData);

          return Response.json({ ok: true, bookingId: bookingRef.id, requiresPayment: true });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return Response.json({ error: msg }, { status: 500 });
        }
      },
    },
  },
});
