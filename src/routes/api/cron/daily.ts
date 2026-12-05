import { createFileRoute } from "@tanstack/react-router";
import { adminDb } from "@/lib/firebase.server";
import { runDailyJobs } from "@/lib/jobs/daily.server";

/**
 * Vercel Cron entrypoint. Vercel sends `Authorization: Bearer $CRON_SECRET`
 * when CRON_SECRET is set on the project.
 */
export const Route = createFileRoute("/api/cron/daily")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const secret = process.env.CRON_SECRET;
        const header = request.headers.get("authorization") ?? "";
        if (!secret || header !== `Bearer ${secret}`) return new Response("Unauthorized", { status: 401 });
        const db = adminDb();
        if (!db) return new Response("Firestore unavailable", { status: 500 });
        try {
          const report = await runDailyJobs(db);
          return Response.json({ ok: true, ...report });
        } catch (err) {
          console.error("[cron/daily]", err);
          return Response.json({ ok: false, error: err instanceof Error ? err.message : String(err) }, { status: 500 });
        }
      },
    },
  },
});
