import { createFileRoute } from "@tanstack/react-router";
import { effectiveSessionPrice } from "@/lib/pricing";
import { adminDb, verifyIdToken } from "@/lib/firebase.server";
import { Timestamp } from "firebase-admin/firestore";

type LockRequest = {
  therapistId: string;
  slotId: string;
  childId?: string;
  notes?: string;
};

const LOCK_MINUTES = 15;

export const Route = createFileRoute("/api/booking/lock")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const decoded = await verifyIdToken(request);
        if (!decoded) return new Response("Unauthorized", { status: 401 });
        const uid = decoded.uid;
        const db = adminDb();
        if (!db) return new Response("Firestore unavailable", { status: 500 });

        let body: LockRequest;
        try { body = await request.json() as LockRequest; }
        catch { return new Response("Bad JSON", { status: 400 }); }
        const { therapistId, slotId, childId, notes } = body ?? {};
        if (!therapistId || !slotId) {
          return new Response("therapistId + slotId required", { status: 400 });
        }

        let childName: string | null = null;
        if (childId) {
          const childSnap = await db.collection("children").doc(childId).get();
          if (!childSnap.exists || childSnap.data()?.parentUid !== uid) {
            return Response.json({ error: "invalid-child" }, { status: 400 });
          }
          childName = childSnap.data()?.name ?? null;
        }

        // Share the patient's onboarding answers with their therapist (they
        // can't read users/{uid} directly) — only what helps the first session.
        let intakeSummary: Record<string, unknown> | null = null;
        try {
          const intake = (await db.collection("users").doc(uid).get()).data()?.intake;
          if (intake) {
            intakeSummary = {
              concerns: intake.concerns ?? [],
              goals: intake.goals ?? [],
              priorTherapy: intake.priorTherapy ?? null,
              sessionLanguage: intake.sessionLanguage ?? null,
              phq2: intake.wellbeing?.phq2 ?? null,
              gad2: intake.wellbeing?.gad2 ?? null,
              safetyConcern: intake.safetyConcern === true,
            };
          }
        } catch { /* non-critical */ }

        const slotRef = db.collection("availabilitySlots").doc(slotId);
        const therapistRef = db.collection("therapists").doc(therapistId);
        const bookingRef = db.collection("bookings").doc();

        try {
          await db.runTransaction(async (tx) => {
            const [slot, therapist] = await Promise.all([tx.get(slotRef), tx.get(therapistRef)]);
            if (!slot.exists) throw new Error("slot-not-found");
            if (!therapist.exists || therapist.data()?.approved !== true) throw new Error("therapist-unavailable");

            const slotData = slot.data()!;
            const now = Timestamp.now();
            if (slotData.therapistId !== therapistId) throw new Error("slot-mismatch");
            const startIso = typeof slotData.startsAt === "string" ? slotData.startsAt : slotData.startsAt?.toDate?.().toISOString?.();
            if (!startIso || new Date(startIso).getTime() < Date.now()) throw new Error("slot-in-past");
            if (therapistId === uid) throw new Error("cannot-book-self");

            if (slotData.status !== "open") {
              const isLocked = slotData.status === "locked";
              const lockedAt = slotData.lockedAt as Timestamp | undefined;
              const sameUserRetry = isLocked && slotData.lockedBy === uid;
              const isExpired = isLocked && lockedAt && (now.toMillis() - lockedAt.toMillis()) > LOCK_MINUTES * 60 * 1000;
              if (!isExpired && !sameUserRetry) {
                throw new Error("slot-unavailable");
              }

              // Reclaiming expired slot! Cancel any existing pending_payment booking linked to this slot
              if (slotData.bookingId) {
                const oldBookingRef = db.collection("bookings").doc(slotData.bookingId);
                const oldBooking = await tx.get(oldBookingRef);
                const oldStatus = oldBooking.data()?.status;
                // A proof under review / confirmed booking must never be overwritten.
                if (oldStatus === "awaiting_verification" || oldStatus === "confirmed") {
                  throw new Error("slot-unavailable");
                }
                if (oldBooking.exists && oldStatus === "pending_payment") {
                  tx.update(oldBookingRef, {
                    status: "cancelled",
                    cancellationReason: "payment_timeout",
                    updatedAt: now,
                  });
                }
              } else {
                // Fallback for legacy slots where bookingId was not stored on the slot
                const oldBookings = await tx.get(db.collection("bookings")
                  .where("slotId", "==", slotId)
                  .where("status", "==", "pending_payment")
                  .limit(1));
                if (!oldBookings.empty) {
                  tx.update(oldBookings.docs[0].ref, {
                    status: "cancelled",
                    cancellationReason: "payment_timeout",
                    updatedAt: now,
                  });
                }
              }
            }

            tx.update(slotRef, { status: "locked", lockedAt: now, lockedBy: uid, bookingId: bookingRef.id });
            tx.set(bookingRef, {
              slotId,
              therapistId,
              patientUid: uid,
              childId: childId ?? null,
              childName,
              status: "pending_payment",
              amount: effectiveSessionPrice(therapist.data() ?? {}),
              currency: therapist.data()?.currency ?? "EGP",
              notes: notes ?? null,
              sessionId: null,
              paymentId: null,
              paymentProvider: null,
              startsAt: startIso,
              endsAt: typeof slotData.endsAt === "string" ? slotData.endsAt : slotData.endsAt?.toDate?.().toISOString?.() ?? null,
              therapistName: therapist.data()?.displayName ?? null,
              intakeSummary,
              createdAt: now,
              updatedAt: now,
            });
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const status = msg === "slot-unavailable" || msg === "slot-in-past" ? 409 : 400;
          return Response.json({ error: msg }, { status });
        }

        const expiresAt = new Date(Date.now() + LOCK_MINUTES * 60 * 1000).toISOString();
        return Response.json({ bookingId: bookingRef.id, expiresAt, lockMinutes: LOCK_MINUTES });
      },
    },
  },
});
