import { createFileRoute } from "@tanstack/react-router";
import { adminDb } from "@/lib/firebase.server";
import { normalizeSchedule } from "@/lib/availability/schedule";
import { needsTopUp, syncTherapistSlots } from "@/lib/availability/slots.server";
import { rateLimit } from "@/lib/rate-limit.server";

/**
 * Called by booking pages before they read slots: tops up a therapist's
 * generated window if it is running short. Cheap no-op otherwise, so it is
 * safe to expose without auth (the work is idempotent and bounded).
 */
export const Route = createFileRoute("/api/availability/ensure")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        let therapistId = "";
        try { therapistId = String(((await request.json()) as { therapistId?: string })?.therapistId ?? ""); }
        catch { return new Response("Bad JSON", { status: 400 }); }
        if (!/^[A-Za-z0-9_-]{6,128}$/.test(therapistId)) return new Response("Bad therapistId", { status: 400 });
        if (!rateLimit(`ensure:${therapistId}`, 6, 60_000)) return Response.json({ ok: true, skipped: "rate" });

        const db = adminDb();
        if (!db) return Response.json({ ok: false, error: "firestore-unavailable" }, { status: 503 });
        const snap = await db.collection("therapists").doc(therapistId).get();
        if (!snap.exists || snap.data()?.approved !== true) return Response.json({ ok: true, skipped: "not-approved" });
        const raw = snap.data()?.schedule;
        if (!raw) return Response.json({ ok: true, skipped: "no-schedule" });
        const schedule = { ...normalizeSchedule(raw), generatedThrough: raw.generatedThrough ?? null };
        if (!needsTopUp(schedule)) return Response.json({ ok: true, skipped: "fresh" });
        const result = await syncTherapistSlots(db, therapistId, schedule);
        return Response.json({ ok: true, ...result });
      },
    },
  },
});
