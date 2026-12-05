/// <reference types="node" />
import type { Firestore } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import {
  expandSchedule,
  normalizeSchedule,
  slotDocId,
  type TherapistSchedule,
} from "./schedule";

export type SyncResult = {
  created: number;
  removed: number;
  kept: number;
  generatedThrough: string;
};

const LOCK_MINUTES = 15;

/**
 * Materialise a therapist's weekly schedule into `availabilitySlots`.
 *
 * Idempotent: slot ids are deterministic, so re-running only creates what is
 * missing. Only *open/closed* slots that were generated from the template
 * (`source: "weekly"`) are ever removed — booked, locked and manually added
 * slots are never touched.
 */
export async function syncTherapistSlots(
  db: Firestore,
  therapistId: string,
  scheduleInput?: TherapistSchedule,
  now = new Date(),
): Promise<SyncResult> {
  const therapistRef = db.collection("therapists").doc(therapistId);
  let schedule = scheduleInput;
  if (!schedule) {
    const snap = await therapistRef.get();
    const raw = snap.data()?.schedule;
    if (!raw) return { created: 0, removed: 0, kept: 0, generatedThrough: now.toISOString() };
    schedule = normalizeSchedule(raw);
  }

  const planned = expandSchedule(schedule, now);
  const plannedById = new Map(planned.map((p) => [slotDocId(therapistId, p.startsAt), p]));

  const existingSnap = await db
    .collection("availabilitySlots")
    .where("therapistId", "==", therapistId)
    .where("startsAt", ">=", now.toISOString())
    .get();

  const existingIds = new Set<string>();
  const toDelete: FirebaseFirestore.DocumentReference[] = [];
  for (const d of existingSnap.docs) {
    existingIds.add(d.id);
    const data = d.data();
    const removable = data.source === "weekly" && (data.status === "open" || data.status === "closed");
    if (removable && !plannedById.has(d.id)) toDelete.push(d.ref);
  }

  const nowIso = now.toISOString();
  const writes: Array<(b: FirebaseFirestore.WriteBatch) => void> = [];
  let created = 0;
  for (const [id, p] of plannedById) {
    if (existingIds.has(id)) continue;
    created++;
    writes.push((b) => b.set(db.collection("availabilitySlots").doc(id), {
      id,
      therapistId,
      startsAt: p.startsAt,
      endsAt: p.endsAt,
      localDate: p.localDate,
      status: "open",
      source: "weekly",
      lockedAt: null,
      lockedBy: null,
      bookingId: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    }));
  }
  for (const ref of toDelete) writes.push((b) => b.delete(ref));

  for (let i = 0; i < writes.length; i += 450) {
    const batch = db.batch();
    writes.slice(i, i + 450).forEach((w) => w(batch));
    await batch.commit();
  }

  const generatedThrough = new Date(now.getTime() + schedule.horizonDays * 86400_000).toISOString();
  await therapistRef.set(
    { schedule: { ...schedule, generatedThrough, updatedAt: nowIso } },
    { merge: true },
  );

  return { created, removed: toDelete.length, kept: existingIds.size - toDelete.length, generatedThrough };
}

/** True when the therapist's generated window is running short. */
export function needsTopUp(schedule: TherapistSchedule | undefined | null, now = new Date()): boolean {
  if (!schedule?.weekly || Object.keys(schedule.weekly).length === 0) return false;
  if (!schedule.generatedThrough) return true;
  const through = new Date(schedule.generatedThrough).getTime();
  // Refresh once a day's worth of the window has been consumed.
  return through - now.getTime() < (schedule.horizonDays - 1) * 86400_000;
}

/**
 * Release slots whose payment lock expired and cancel the abandoned
 * pending_payment bookings attached to them.
 */
export async function releaseExpiredLocks(db: Firestore, now = new Date()): Promise<number> {
  const cutoff = Timestamp.fromMillis(now.getTime() - LOCK_MINUTES * 60_000);
  const snap = await db.collection("availabilitySlots").where("status", "==", "locked").limit(300).get();
  let released = 0;
  for (const d of snap.docs) {
    const lockedAt = d.get("lockedAt") as Timestamp | string | null;
    const lockedMs = lockedAt instanceof Timestamp ? lockedAt.toMillis() : lockedAt ? new Date(lockedAt).getTime() : 0;
    if (lockedMs > cutoff.toMillis()) continue;
    const bookingId = d.get("bookingId") as string | null;
    await db.runTransaction(async (tx) => {
      let keepLocked = false;
      if (bookingId) {
        const bRef = db.collection("bookings").doc(bookingId);
        const b = await tx.get(bRef);
        const status = b.data()?.status;
        // A proof is under review → keep the slot held for the patient.
        if (status === "awaiting_verification") keepLocked = true;
        else if (status === "confirmed") {
          tx.update(d.ref, { status: "booked", updatedAt: now.toISOString() });
          return;
        } else if (status === "pending_payment") {
          tx.update(bRef, { status: "cancelled", cancellationReason: "payment_timeout", updatedAt: Timestamp.fromDate(now) });
        }
      }
      if (keepLocked) return;
      tx.update(d.ref, { status: "open", lockedAt: null, lockedBy: null, bookingId: null, updatedAt: now.toISOString() });
      released++;
    });
  }
  return released;
}
