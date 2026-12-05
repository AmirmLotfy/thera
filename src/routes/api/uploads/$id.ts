import { createFileRoute } from "@tanstack/react-router";
import { adminDb } from "@/lib/firebase.server";
import { loadUpload } from "@/lib/uploads/uploads.server";

export const Route = createFileRoute("/api/uploads/$id")({
  server: {
    handlers: {
      GET: async ({ request, params }) => {
        const db = adminDb();
        if (!db) return new Response("Firestore unavailable", { status: 500 });
        const key = new URL(request.url).searchParams.get("k");
        const file = await loadUpload(db, params.id, key);
        if (!file) return new Response("Not found", { status: 404 });
        if (file.forbidden) return new Response("Forbidden", { status: 403 });
        const inline = /^image\/|^application\/pdf$/.test(file.contentType);
        return new Response(new Uint8Array(file.bytes), {
          headers: {
            "Content-Type": file.contentType,
            "Content-Length": String(file.bytes.length),
            "Content-Disposition": `${inline ? "inline" : "attachment"}; filename="${file.fileName.replace(/[^\w.\-]+/g, "_")}"`,
            "Cache-Control": "private, max-age=86400, immutable",
            "X-Content-Type-Options": "nosniff",
          },
        });
      },
    },
  },
});
