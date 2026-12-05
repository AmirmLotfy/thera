/// <reference types="node" />
import type { Firestore } from "firebase-admin/firestore";
import { randomBytes } from "node:crypto";

/**
 * File uploads stored in Firestore instead of Cloud Storage.
 *
 * Cloud Storage for Firebase requires the paid Blaze plan; Firestore does
 * not. Files are split into ≤ 600 KB chunks (Firestore's document limit is
 * 1 MiB) under `uploads/{id}/chunks/{n}` and served back through
 * `/api/uploads/{id}?k=<key>`, where the random key acts like a Storage
 * download token (capability URL).
 */

export type UploadPurpose = "payment_proof" | "cv" | "avatar" | "report";

export const UPLOAD_RULES: Record<UploadPurpose, { maxBytes: number; types: RegExp; public: boolean }> = {
  payment_proof: { maxBytes: 4 * 1024 * 1024, types: /^(image\/(png|jpe?g|webp|heic|heif)|application\/pdf)$/, public: false },
  cv: { maxBytes: 5 * 1024 * 1024, types: /^application\/pdf$/, public: false },
  avatar: { maxBytes: 1 * 1024 * 1024, types: /^image\/(png|jpe?g|webp)$/, public: true },
  report: { maxBytes: 5 * 1024 * 1024, types: /^(image\/(png|jpe?g|webp)|application\/pdf)$/, public: false },
};

const CHUNK = 600 * 1024;

export async function saveUpload(db: Firestore, opts: {
  ownerUid: string;
  purpose: UploadPurpose;
  contentType: string;
  fileName: string;
  bytes: Buffer;
}): Promise<{ id: string; url: string; size: number }> {
  const ref = db.collection("uploads").doc();
  const key = randomBytes(18).toString("base64url");
  const chunks = Math.ceil(opts.bytes.length / CHUNK) || 1;
  const batch = db.batch();
  batch.set(ref, {
    id: ref.id,
    ownerUid: opts.ownerUid,
    purpose: opts.purpose,
    contentType: opts.contentType,
    fileName: opts.fileName.slice(0, 120),
    size: opts.bytes.length,
    chunks,
    key,
    createdAt: new Date(),
  });
  for (let i = 0; i < chunks; i++) {
    batch.set(ref.collection("chunks").doc(String(i).padStart(3, "0")), {
      i,
      data: opts.bytes.subarray(i * CHUNK, (i + 1) * CHUNK),
    });
  }
  await batch.commit();
  return { id: ref.id, url: `/api/uploads/${ref.id}?k=${key}`, size: opts.bytes.length };
}

export async function loadUpload(db: Firestore, id: string, key: string | null) {
  if (!/^[A-Za-z0-9]{10,40}$/.test(id)) return null;
  const ref = db.collection("uploads").doc(id);
  const snap = await ref.get();
  if (!snap.exists) return null;
  const meta = snap.data()!;
  if (!key || key !== meta.key) return { forbidden: true as const };
  const parts = await ref.collection("chunks").orderBy("i", "asc").get();
  const buf = Buffer.concat(parts.docs.map((d) => {
    const data = d.get("data");
    // Admin SDK returns Bytes as Buffer; tolerate base64 strings too.
    if (Buffer.isBuffer(data)) return data;
    if (data instanceof Uint8Array) return Buffer.from(data);
    return Buffer.from(String(data ?? ""), "base64");
  }));
  return { forbidden: false as const, contentType: meta.contentType as string, fileName: meta.fileName as string, bytes: buf };
}
