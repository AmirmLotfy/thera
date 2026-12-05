/// <reference types="node" />
import type { Firestore } from "firebase-admin/firestore";
import { Timestamp } from "firebase-admin/firestore";
import { normalizeSchedule } from "@/lib/availability/schedule";
import { releaseExpiredLocks, syncTherapistSlots } from "@/lib/availability/slots.server";
import { notificationPayload } from "@/lib/notifications/copy";

/**
 * Daily housekeeping — replaces the Cloud Functions schedulers, which need
 * the paid Blaze plan. Triggered by Vercel Cron (see vercel.json).
 */
export async function runDailyJobs(db: Firestore, now = new Date()) {
  const report: Record<string, unknown> = { at: now.toISOString() };

  // 1. Top up every approved therapist's generated slots.
  const therapists = await db.collection("therapists").where("approved", "==", true).get();
  let created = 0;
  let synced = 0;
  for (const t of therapists.docs) {
    const raw = t.get("schedule");
    if (!raw) continue;
    try {
      const r = await syncTherapistSlots(db, t.id, normalizeSchedule(raw), now);
      created += r.created;
      synced++;
    } catch (err) {
      console.warn("[cron] sync failed", t.id, err);
    }
  }
  report.slots = { therapists: synced, created };

  // 2. Release abandoned payment locks.
  report.locksReleased = await releaseExpiredLocks(db, now);

  // 3. Session reminders for the next 24 hours (once per session).
  const from = now.toISOString();
  const to = new Date(now.getTime() + 24 * 3600_000).toISOString();
  const upcoming = await db.collection("sessions")
    .where("status", "==", "upcoming")
    .where("startsAt", ">=", from)
    .where("startsAt", "<=", to)
    .limit(300)
    .get();
  let reminded = 0;
  const batch = db.batch();
  for (const s of upcoming.docs) {
    if (s.get("reminder24Sent")) continue;
    const ts = Timestamp.fromDate(now);
    for (const uid of [s.get("patientUid"), s.get("therapistId")].filter(Boolean)) {
      batch.set(db.collection("notifications").doc(), {
        ...notificationPayload(uid, "reminder.24h"),
        href: null,
        sessionId: s.id,
        createdAt: ts,
      });
    }
    batch.update(s.ref, { reminder24Sent: true });
    reminded++;
  }

  // 4. Close out sessions that finished more than 2 hours ago.
  const staleCutoff = new Date(now.getTime() - 2 * 3600_000).toISOString();
  const stale = await db.collection("sessions")
    .where("status", "==", "upcoming")
    .where("startsAt", "<", staleCutoff)
    .limit(300)
    .get();
  let closed = 0;
  for (const s of stale.docs) {
    const endsAt = s.get("endsAt");
    const endIso = typeof endsAt === "string" ? endsAt : endsAt?.toDate?.().toISOString?.();
    if (endIso && endIso > staleCutoff) continue;
    batch.update(s.ref, {
      status: s.get("startedAt") ? "ended" : "missed",
      updatedAt: Timestamp.fromDate(now),
    });
    closed++;
  }
  await batch.commit();
  report.reminders = reminded;
  report.sessionsClosed = closed;

  // 5. Retention: drop admin logs older than 60 days.
  const cutoff = Timestamp.fromMillis(now.getTime() - 60 * 86400_000);
  const old = await db.collection("adminLogs").where("createdAt", "<", cutoff).limit(400).get();
  if (!old.empty) {
    const b = db.batch();
    old.docs.forEach((d) => b.delete(d.ref));
    await b.commit();
  }
  report.logsPruned = old.size;

  return report;
}
