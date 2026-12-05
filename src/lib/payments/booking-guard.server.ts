/// <reference types="node" />
import type { Firestore, DocumentSnapshot } from "firebase-admin/firestore";

export type PayableCheck =
  | { ok: true; booking: FirebaseFirestore.DocumentData; snap: DocumentSnapshot; alreadyConfirmed: boolean }
  | { ok: false; status: number; error: string };

/**
 * Shared checks before taking payment for a booking: it exists, belongs to
 * the caller, is still payable, and (for scheduled bookings) the caller
 * still holds the slot lock.
 */
export async function checkPayable(db: Firestore, bookingId: string, uid: string): Promise<PayableCheck> {
  if (!bookingId || typeof bookingId !== "string") return { ok: false, status: 400, error: "bookingId-required" };
  const snap = await db.collection("bookings").doc(bookingId).get();
  if (!snap.exists) return { ok: false, status: 404, error: "booking-not-found" };
  const booking = snap.data()!;
  if (booking.patientUid !== uid) return { ok: false, status: 403, error: "forbidden" };
  if (booking.status === "confirmed") return { ok: true, booking, snap, alreadyConfirmed: true };
  if (booking.status !== "pending_payment") return { ok: false, status: 409, error: "booking-not-payable" };

  if (booking.slotId) {
    const slot = await db.collection("availabilitySlots").doc(booking.slotId).get();
    const s = slot.data();
    if (!slot.exists || s?.status !== "locked" || s?.lockedBy !== uid || s?.bookingId !== snap.id) {
      return { ok: false, status: 409, error: "slot-lock-expired" };
    }
  } else if (booking.isInstant) {
    // Instant sessions must be paid within 15 minutes of starting checkout.
    const created = booking.createdAt?.toMillis?.() ?? 0;
    if (Date.now() - created > 15 * 60_000) return { ok: false, status: 409, error: "instant-expired" };
  }
  return { ok: true, booking, snap, alreadyConfirmed: false };
}

/** Human-friendly receipt number, e.g. THR-7F3K-92QD. */
export function receiptNumber(seed: string) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let h = 2166136261;
  for (const c of seed + Date.now()) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  let out = "";
  for (let i = 0; i < 8; i++) { out += alphabet[h % alphabet.length]; h = Math.floor(h / alphabet.length) || (h * 31 + i) >>> 0; }
  return `THR-${out.slice(0, 4)}-${out.slice(4)}`;
}
