import type { Firestore } from "firebase-admin/firestore";
import { Timestamp, FieldValue } from "firebase-admin/firestore";
import { careThreadId } from "@/lib/care/ids";

export { careThreadId };

export async function upsertCareThread(
  db: Firestore,
  opts: { patientUid: string; therapistId: string; bookingId: string },
) {
  const id = careThreadId(opts.patientUid, opts.therapistId);
  const ref = db.collection("careThreads").doc(id);
  const [snap, patient, therapist] = await Promise.all([
    ref.get(),
    db.collection("users").doc(opts.patientUid).get(),
    db.collection("therapists").doc(opts.therapistId).get(),
  ]);
  // Names are denormalised so each side can label the thread without
  // reading the other's private profile.
  const names = {
    patientName: (patient.get("displayName") as string | undefined) ?? null,
    therapistName: (therapist.get("displayName") as string | undefined) ?? null,
    therapistPhotoUrl: (therapist.get("photoUrl") as string | undefined) ?? null,
  };
  const now = Timestamp.now();
  if (snap.exists) {
    await ref.update({
      bookingIds: FieldValue.arrayUnion(opts.bookingId),
      status: "active",
      ...names,
      updatedAt: now,
    });
  } else {
    await ref.set({
      id,
      patientUid: opts.patientUid,
      therapistId: opts.therapistId,
      ...names,
      bookingIds: [opts.bookingId],
      status: "active",
      lastMessageAt: now,
      lastMessagePreview: null,
      createdAt: now,
      updatedAt: now,
    });
  }
  return id;
}
