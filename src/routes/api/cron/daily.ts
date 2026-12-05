import { createFileRoute } from "@tanstack/react-router";
import { FieldValue, Timestamp } from "firebase-admin/firestore";
import { adminDb } from "@/lib/firebase.server";
import { runDailyJobs } from "@/lib/jobs/daily.server";

/** Minimum gap between runs that aren't authenticated with CRON_SECRET. */
const COOLDOWN_MS = 6 * 3600_000;

/**
 * Vercel Cron entrypoint (vercel.json → daily at 02:00 UTC).
 *
 * Accepted when either:
 *  - `Authorization: Bearer $CRON_SECRET` matches (Vercel sends it automatically
 *    once CRON_SECRET is set on the project), or
 *  - the request comes from Vercel Cron (`vercel-cron` user agent).
 *
 * The daily jobs are idempotent upkeep (top up slots, release expired payment
 * holds, one-time reminders), and non-secret runs are limited to one per
 * 6 hours via a Firestore lease — so a spoofed user agent can at most trigger
 * the same harmless maintenance early.
 */
export const Route = createFileRoute("/api/cron/daily")({
  server: {
    handlers: {
      GET: async ({ request }) => {
        const secret = process.env.CRON_SECRET;
        const authed = !!secret && (request.headers.get("authorization") ?? "") === `Bearer ${secret}`;
        const fromVercelCron = /vercel-cron/i.test(request.headers.get("user-agent") ?? "");
        if (!authed && !fromVercelCron) return new Response("Unauthorized", { status: 401 });

        const db = adminDb();
        if (!db) return new Response("Firestore unavailable", { status: 500 });

        if (!authed) {
          const lease = db.collection("config").doc("cron_daily");
          const allowed = await db.runTransaction(async (tx) => {
            const snap = await tx.get(lease);
            const last = (snap.get("lastRunAt") as Timestamp | undefined)?.toMillis() ?? 0;
            if (Date.now() - last < COOLDOWN_MS) return false;
            tx.set(lease, { lastRunAt: FieldValue.serverTimestamp() }, { merge: true });
            return true;
          });
          if (!allowed) return Response.json({ ok: true, skipped: "cooldown" });
        }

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
