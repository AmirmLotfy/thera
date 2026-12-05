import { auth } from "@/lib/firebase";

export type UploadPurpose = "payment_proof" | "cv" | "avatar" | "report";

/** Downscale photos before upload so they stay small and fast. */
async function compressImage(file: File, maxSide: number, quality = 0.82): Promise<File> {
  if (!/^image\/(png|jpe?g|webp)$/i.test(file.type) || typeof createImageBitmap === "undefined") return file;
  try {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, maxSide / Math.max(bmp.width, bmp.height));
    if (scale === 1 && file.size < 400 * 1024) return file;
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(bmp.width * scale);
    canvas.height = Math.round(bmp.height * scale);
    canvas.getContext("2d")!.drawImage(bmp, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", quality));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.\w+$/, "") + ".jpg", { type: "image/jpeg" });
  } catch {
    return file;
  }
}

export class UploadError extends Error {
  constructor(public code: string) { super(code); }
}

/** Upload a file through the server; returns a URL usable in <img>/<a>. */
export async function uploadFile(file: File, purpose: UploadPurpose): Promise<{ id: string; url: string }> {
  const prepared = purpose === "avatar" ? await compressImage(file, 512) : purpose === "payment_proof" ? await compressImage(file, 1600) : file;
  const token = await auth?.currentUser?.getIdToken();
  if (!token) throw new UploadError("unauthorized");
  const fd = new FormData();
  fd.append("purpose", purpose);
  fd.append("file", prepared, prepared.name);
  const res = await fetch("/api/uploads/create", { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: fd });
  const data = await res.json().catch(() => ({})) as { url?: string; id?: string; error?: string };
  if (!res.ok || !data.url || !data.id) throw new UploadError(data.error ?? `http_${res.status}`);
  return { id: data.id, url: data.url };
}

export function uploadErrorMessage(code: string, locale: "en" | "ar"): string {
  const ar = locale === "ar";
  switch (code) {
    case "too_large": return ar ? "الملف كبير جدًا." : "That file is too large.";
    case "invalid_type":
    case "invalid_content": return ar ? "نوع الملف غير مدعوم." : "That file type isn't supported.";
    case "rate_limited": return ar ? "محاولات كثيرة، انتظر دقيقة." : "Too many uploads — wait a minute.";
    default: return ar ? "تعذّر رفع الملف." : "Couldn't upload the file.";
  }
}
