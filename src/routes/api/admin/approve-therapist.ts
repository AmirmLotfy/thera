import { createFileRoute } from "@tanstack/react-router";
import { effectiveSessionPrice } from "@/lib/pricing";
import { adminAuth, adminDb, isAdminCaller, verifyIdToken } from "@/lib/firebase.server";
import { normalizeSchedule, defaultSchedule } from "@/lib/availability/schedule";
import { syncTherapistSlots } from "@/lib/availability/slots.server";
import { Timestamp } from "firebase-admin/firestore";
import { notificationPayload } from "@/lib/notifications/copy";
import {
  sendResendEmail,
  therapistApprovedEmailAr,
  therapistApprovedEmailEn,
  therapistRejectedEmailAr,
  therapistRejectedEmailEn,
} from "@/lib/email/resend.server";

type Body = {
  applicationId: string;
  decision: "approve" | "reject" | "review";
  reason?: string;
};

export const Route = createFileRoute("/api/admin/approve-therapist")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const decoded = await verifyIdToken(request);
        if (!decoded) return new Response("Unauthorized", { status: 401 });
        if (!(await isAdminCaller(decoded))) return new Response("Forbidden", { status: 403 });

        const db = adminDb(); const auth = adminAuth();
        if (!db || !auth) return new Response("Admin SDK unavailable", { status: 500 });
        let body: Body;
        try { body = await request.json() as Body; }
        catch { return new Response("Bad JSON", { status: 400 }); }

        const appRef = db.collection("therapistApplications").doc(body.applicationId);
        const snap = await appRef.get();
        if (!snap.exists) return new Response("Application not found", { status: 404 });
        const app = snap.data()!;
        const now = Timestamp.now();

        if (body.decision === "review") {
          const userRef = db.collection("users").doc(app.uid);
          await db.runTransaction(async (tx) => {
            tx.update(appRef, { status: "under_review", reviewedAt: now });
            tx.update(userRef, { therapistApplicationStatus: "under_review" });
            tx.set(db.collection("adminLogs").doc(), {
              kind: "therapist_review_started",
              uid: decoded.uid,
              payload: { applicationId: body.applicationId, therapistUid: app.uid },
              createdAt: now,
            });
          });
          return Response.json({ ok: true, decision: "review" });
        }

        if (body.decision === "reject") {
          const userRef = db.collection("users").doc(app.uid);
          await db.runTransaction(async (tx) => {
            tx.update(appRef, { status: "rejected", adminNote: body.reason ?? null, reviewedAt: now });
            tx.update(userRef, { therapistApplicationStatus: "rejected" });
            tx.set(db.collection("notifications").doc(), {
              ...notificationPayload(app.uid, "approval.rejected"),
              createdAt: now,
            });
            tx.set(db.collection("adminLogs").doc(), {
              kind: "therapist_rejected",
              uid: decoded.uid,
              payload: { applicationId: body.applicationId, reason: body.reason ?? null },
              createdAt: now,
            });
          });
          const appUrl = process.env.PUBLIC_SITE_URL?.replace(/\/$/, "") || "https://www.wethera.site";
          const email = (app.email as string | undefined) ?? (await auth.getUser(app.uid).catch(() => null))?.email;
          if (email) {
            const userSnap = await db.collection("users").doc(app.uid).get();
            const lang = userSnap.data()?.language === "ar" ? "ar" : "en";
            const tpl = lang === "ar"
              ? therapistRejectedEmailAr(appUrl, body.reason ?? null)
              : therapistRejectedEmailEn(appUrl, body.reason ?? null);
            await sendResendEmail({ to: email, ...tpl });
          }
          return Response.json({ ok: true, decision: "reject" });
        }

        // Approve: grant custom claim, create /therapists/{uid} doc if missing
        await auth.setCustomUserClaims(app.uid, { role: "therapist" });

        const therapistRef = db.collection("therapists").doc(app.uid);
        let schedule;
        try { schedule = app.schedule ? normalizeSchedule(app.schedule) : defaultSchedule(app.timezone ?? "Africa/Cairo"); }
        catch { schedule = defaultSchedule(app.timezone ?? "Africa/Cairo"); }
        await db.runTransaction(async (tx) => {
          tx.update(appRef, { status: "approved", reviewedAt: now, adminNote: null });
          tx.set(therapistRef, {
            id: app.uid,
            uid: app.uid,
            displayName: app.displayName,
            title: app.title ?? null,
            bio: app.bio ?? "",
            specialties: app.specialties ?? [app.specialty ?? "general"],
            languages: app.languages ?? ["en"],
            pricingMode: app.pricingMode === "hourly" ? "hourly" : "per_session",
            hourlyRate: app.pricingMode === "hourly" ? app.hourlyRate ?? null : null,
            pricePerSession: effectiveSessionPrice(app),
            currency: app.currency ?? "EGP",
            format: app.format ?? "online",
            yearsExperience: app.yearsExperience ?? null,
            education: app.education ?? [],
            certifications: app.certifications ?? [],
            approaches: app.approaches ?? [],
            ageGroups: app.ageGroups ?? ["adults"],
            gender: app.gender ?? null,
            licenseNumber: app.licenseNumber ?? app.license ?? null,
            sessionMinutes: app.sessionMinutes ?? 50,
            ...(app.instapay ? { instapay: app.instapay } : {}),
            rating: 0,
            ratingCount: 0,
            approved: true,
            createdAt: now,
          }, { merge: true });
          tx.update(db.collection("users").doc(app.uid), { role: "therapist", therapistApplicationStatus: "approved" });
          tx.set(db.collection("notifications").doc(), {
            ...notificationPayload(app.uid, "approval.granted"),
            createdAt: now,
          });
          tx.set(db.collection("adminLogs").doc(), {
            kind: "therapist_approved",
            uid: decoded.uid,
            payload: { applicationId: body.applicationId, therapistUid: app.uid },
            createdAt: now,
          });
        });

        // Materialise the weekly hours into bookable slots straight away.
        try { await syncTherapistSlots(db, app.uid, schedule); }
        catch (err) { console.warn("[approve-therapist] slot sync failed", err); }

        const appUrl = process.env.PUBLIC_SITE_URL?.replace(/\/$/, "") || "https://www.wethera.site";
        const email = (app.email as string | undefined) ?? (await auth.getUser(app.uid).catch(() => null))?.email;
        if (email) {
          const userSnap = await db.collection("users").doc(app.uid).get();
          const lang = userSnap.data()?.language === "ar" ? "ar" : "en";
          const tpl = lang === "ar" ? therapistApprovedEmailAr(appUrl) : therapistApprovedEmailEn(appUrl);
          await sendResendEmail({ to: email, ...tpl });
        }

        return Response.json({ ok: true, decision: "approve" });
      },
    },
  },
});
