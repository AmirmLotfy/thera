import { createFileRoute } from "@tanstack/react-router";
import { adminDb, verifyIdToken } from "@/lib/firebase.server";
import { saveUpload, UPLOAD_RULES, type UploadPurpose } from "@/lib/uploads/uploads.server";
import { rateLimit } from "@/lib/rate-limit.server";

export const Route = createFileRoute("/api/uploads/create")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const decoded = await verifyIdToken(request);
        if (!decoded) return new Response("Unauthorized", { status: 401 });
        if (!rateLimit(`upload:${decoded.uid}`, 15, 60_000)) return Response.json({ error: "rate_limited" }, { status: 429 });
        const db = adminDb();
        if (!db) return new Response("Firestore unavailable", { status: 500 });

        let form: FormData;
        try { form = await request.formData(); } catch { return Response.json({ error: "invalid_form" }, { status: 400 }); }
        const purpose = String(form.get("purpose") ?? "") as UploadPurpose;
        const rule = UPLOAD_RULES[purpose];
        if (!rule) return Response.json({ error: "invalid_purpose" }, { status: 400 });
        const file = form.get("file");
        if (!file || typeof file === "string") return Response.json({ error: "missing_file" }, { status: 400 });
        const blob = file as File;
        const type = (blob.type || "").toLowerCase();
        if (!rule.types.test(type)) return Response.json({ error: "invalid_type" }, { status: 415 });
        if (blob.size > rule.maxBytes) return Response.json({ error: "too_large", maxBytes: rule.maxBytes }, { status: 413 });

        const bytes = Buffer.from(await blob.arrayBuffer());
        // Cheap magic-number check so a renamed file can't slip through.
        const head = bytes.subarray(0, 12).toString("hex");
        const isPdf = bytes.subarray(0, 5).toString() === "%PDF-";
        const isImg = /^(ffd8ff|89504e47|52494646)/.test(head) || /66747970(68656963|68656978|6d696631|6d736631)/.test(head);
        if (type === "application/pdf" ? !isPdf : !isImg) return Response.json({ error: "invalid_content" }, { status: 415 });

        const saved = await saveUpload(db, {
          ownerUid: decoded.uid,
          purpose,
          contentType: type,
          fileName: blob.name || "upload",
          bytes,
        });
        return Response.json({ ok: true, ...saved });
      },
    },
  },
});
