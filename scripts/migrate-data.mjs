#!/usr/bin/env node
/**
 * One-off data migration for the schedule / payments / onboarding upgrade.
 *
 *   node scripts/migrate-data.mjs            # dry run: report only, writes nothing
 *   node scripts/migrate-data.mjs --apply    # back up affected docs, then write
 *
 * Every document that will change is saved first to scripts/backups/<time>.json
 * (git-ignored), so changes can be inspected or restored.
 *
 * What it does:
 *  1. users.role "individual" (legacy)        → "adult"
 *  2. bookings / sessions / availabilitySlots  startsAt/endsAt Timestamp → ISO string
 *     (all queries compare ISO strings; Timestamps silently drop out of results)
 *  3. slots locked > 15 min                    → released; their pending_payment booking → cancelled
 *  4. approved therapists without a schedule   → default weekly hours (Sun–Thu 10–14, 17–21 Cairo)
 *     so slots are generated automatically on the next visit / daily cron
 */
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { cert, initializeApp, getApps } from "firebase-admin/app";
import { getFirestore, Timestamp } from "firebase-admin/firestore";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const APPLY = process.argv.includes("--apply");
const LOCK_MS = 15 * 60_000;

function loadEnv() {
  for (const f of [".env.production.local", ".env.local"]) {
    const path = join(root, f);
    if (!existsSync(path)) continue;
    for (const line of readFileSync(path, "utf8").split("\n")) {
      const m = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
      if (!m || process.env[m[1]]) continue;
      let v = m[2].trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      process.env[m[1]] = v;
    }
  }
}

function bootstrap() {
  if (getApps().length) return;
  loadEnv();
  const raw = process.env.FIREBASE_ADMIN_KEY;
  if (!raw) { console.error("FIREBASE_ADMIN_KEY required"); process.exit(1); }
  const parsed = JSON.parse(raw);
  initializeApp({
    credential: cert({
      projectId: parsed.project_id,
      clientEmail: parsed.client_email,
      privateKey: parsed.private_key?.replace(/\\n/g, "\n"),
    }),
  });
}

const toIso = (v) => {
  if (!v) return v;
  if (typeof v === "string") return v;
  if (v instanceof Timestamp) return v.toDate().toISOString();
  if (typeof v.toDate === "function") return v.toDate().toISOString();
  if (typeof v._seconds === "number") return new Date(v._seconds * 1000).toISOString();
  return v;
};
const toMs = (v) => (v ? new Date(toIso(v)).getTime() : 0);
const serialise = (data) => JSON.parse(JSON.stringify(data, (_k, v) => (v instanceof Timestamp ? { __ts: v.toDate().toISOString() } : v)));

const workday = [{ start: "10:00", end: "14:00" }, { start: "17:00", end: "21:00" }];
const DEFAULT_SCHEDULE = {
  timezone: "Africa/Cairo", slotMinutes: 60, horizonDays: 28, minNoticeHours: 2,
  weekly: { 0: workday, 1: workday, 2: workday, 3: workday, 4: workday }, blockedDates: [], generatedThrough: null,
};

async function main() {
  bootstrap();
  const db = getFirestore();
  const now = Date.now();
  /** @type {{ path: string, before: unknown, update: Record<string, unknown>, why: string }[]} */
  const plan = [];
  const add = (doc, update, why) => plan.push({ ref: doc.ref, path: doc.ref.path, before: serialise(doc.data()), update, why });

  // 1. Legacy roles
  const users = await db.collection("users").where("role", "==", "individual").get();
  users.docs.forEach((d) => add(d, { role: "adult" }, "role individual→adult"));

  // 2. Timestamp → ISO
  for (const col of ["bookings", "sessions", "availabilitySlots"]) {
    const snap = await db.collection(col).get();
    for (const d of snap.docs) {
      const u = {};
      for (const f of ["startsAt", "endsAt"]) {
        const v = d.get(f);
        if (v && typeof v !== "string") u[f] = toIso(v);
      }
      if (Object.keys(u).length) add(d, u, `${col}: Timestamp→ISO`);
    }
  }

  // 3. Stale locks + abandoned bookings
  const locked = await db.collection("availabilitySlots").where("status", "==", "locked").get();
  const touchedBookings = new Set();
  for (const s of locked.docs) {
    if (now - toMs(s.get("lockedAt")) < LOCK_MS) continue;
    const bookingId = s.get("bookingId");
    if (bookingId) {
      const b = await db.collection("bookings").doc(bookingId).get();
      const st = b.get("status");
      if (st === "awaiting_verification") continue; // proof under review keeps the hold
      if (st === "confirmed") { add(s, { status: "booked" }, "slot locked but booking confirmed"); continue; }
      if (st === "pending_payment") {
        add(b, { status: "cancelled", cancellationReason: "payment_timeout", updatedAt: Timestamp.now() }, "abandoned pending_payment");
        touchedBookings.add(b.id);
      }
    }
    add(s, { status: "open", lockedAt: null, lockedBy: null, bookingId: null, updatedAt: new Date().toISOString() }, "release stale lock");
  }
  const pending = await db.collection("bookings").where("status", "==", "pending_payment").get();
  for (const b of pending.docs) {
    if (touchedBookings.has(b.id)) continue;
    if (now - toMs(b.get("createdAt")) > 60 * 60_000) {
      add(b, { status: "cancelled", cancellationReason: "payment_timeout", updatedAt: Timestamp.now() }, "pending_payment older than 1h");
    }
  }

  // 4. Approved therapists with no weekly schedule
  const therapists = await db.collection("therapists").where("approved", "==", true).get();
  therapists.docs.filter((t) => !t.get("schedule")).forEach((t) => add(t, { schedule: DEFAULT_SCHEDULE }, "default weekly schedule"));

  // Report
  const counts = plan.reduce((m, p) => ((m[p.why] = (m[p.why] ?? 0) + 1), m), {});
  console.log(APPLY ? "APPLY mode" : "DRY RUN (pass --apply to write)");
  console.table(counts);
  if (!plan.length) { console.log("Nothing to migrate."); return; }
  if (!APPLY) return;

  const dir = join(root, "scripts", "backups");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `migration-${new Date().toISOString().replace(/[:.]/g, "-")}.json`);
  writeFileSync(file, JSON.stringify(plan.map(({ path, before, update, why }) => ({ path, why, update, before })), null, 2));
  console.log(`Backup written: ${file}`);

  for (let i = 0; i < plan.length; i += 400) {
    const batch = db.batch();
    plan.slice(i, i + 400).forEach((p) => batch.update(p.ref, p.update));
    await batch.commit();
  }
  console.log(`Applied ${plan.length} updates.`);
}

main().catch((err) => { console.error(err); process.exit(1); });
