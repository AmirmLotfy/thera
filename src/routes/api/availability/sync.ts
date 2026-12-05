import { createFileRoute } from "@tanstack/react-router";
import { effectiveSessionPrice } from "@/lib/pricing";
import { adminDb, resolveRole, verifyIdToken } from "@/lib/firebase.server";
import { normalizeSchedule } from "@/lib/availability/schedule";
import { syncTherapistSlots } from "@/lib/availability/slots.server";
import { rateLimit } from "@/lib/rate-limit.server";

type Body = { schedule?: unknown; therapistId?: string };

/**
 * Save a therapist's weekly hours and (re)generate their bookable slots.
 * Therapists manage their own schedule; admins may manage anyone's.
 */
export const Route = createFileRoute("/api/availability/sync")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const decoded = await verifyIdToken(request);
        if (!decoded) return new Response("Unauthorized", { status: 401 });
        const db = adminDb();
        if (!db) return new Response("Firestore unavailable", { status: 500 });
        if (!rateLimit(`sync:${decoded.uid}`, 20, 60_000)) {
          return Response.json({ error: "rate_limited" }, { status: 429 });
        }

        let body: Body = {};
        try { body = (await request.json()) as Body; } catch { /* empty body = resync */ }

        const role = await resolveRole(decoded);
        const therapistId = role === "admin" && body.therapistId ? body.therapistId : decoded.uid;
        if (role !== "admin" && role !== "therapist") return new Response("Forbidden", { status: 403 });

        const tSnap = await db.collection("therapists").doc(therapistId).get();
        if (!tSnap.exists) return Response.json({ error: "therapist-not-found" }, { status: 404 });

        let schedule;
        try {
          schedule = body.schedule
            ? normalizeSchedule(body.schedule)
            : normalizeSchedule(tSnap.data()?.schedule ?? {});
        } catch (err) {
          return Response.json({ error: err instanceof Error ? err.message : "invalid-schedule" }, { status: 400 });
        }

        // Keep the public "session length" in step with the slot length, and
        // re-prorate hourly pricing so the listed price matches what's charged.
        const t = tSnap.data() ?? {};
        const current = Number(t.sessionMinutes) || 0;
        const sessionMinutes = current >= 30 && current <= schedule.slotMinutes
          ? current
          : Math.max(30, schedule.slotMinutes - 10);
        await tSnap.ref.set({
          sessionMinutes,
          ...(t.pricingMode === "hourly" ? { pricePerSession: effectiveSessionPrice({ ...t, sessionMinutes }) } : {}),
        }, { merge: true });
        const result = await syncTherapistSlots(db, therapistId, schedule);
        return Response.json({ ok: true, schedule, ...result });
      },
    },
  },
});
