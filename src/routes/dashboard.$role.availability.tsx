import { createFileRoute, Link } from "@tanstack/react-router";
import { SiteShell } from "@/components/site/SiteShell";
import { RouteGuard } from "@/components/site/RouteGuard";
import { useI18n } from "@/i18n/I18nProvider";
import { useAuth } from "@/lib/auth";
import { db, isFirebaseConfigured } from "@/lib/firebase";
import {
  collection, deleteDoc, doc, getDoc, limit, onSnapshot, orderBy, query, setDoc, updateDoc, where,
} from "firebase/firestore";
import {
  Loader2, Check, QrCode, CalendarDays, Clock3, ListChecks, Wallet, Plus, Trash2, Copy,
  Video, ChevronLeft, ChevronRight, AlertTriangle, CircleDot, CalendarX2, Tag,
} from "lucide-react";
import { effectiveSessionPrice, type PricingMode } from "@/lib/pricing";
import { majorToMinor, minorToMajor, priceLabel } from "@/lib/money";
import * as React from "react";
import { toast } from "sonner";
import type { AvailabilitySlot, SessionDoc } from "@/lib/types";
import {
  COMMON_TIMEZONES, HORIZON_OPTIONS, NOTICE_OPTIONS, SLOT_MINUTE_OPTIONS, WEEKDAY_LABELS, WEEKDAY_ORDER,
  defaultSchedule, expandSchedule, normalizeSchedule, slotDocId, toIso, toMinutes, weeklyHoursPerWeek,
  type TherapistSchedule, type TimeRange, type WeekdayKey,
} from "@/lib/availability/schedule";

export const Route = createFileRoute("/dashboard/$role/availability")({
  head: () => ({ meta: [{ title: "Schedule — Thera" }] }),
  validateSearch: (s: Record<string, unknown>) => ({
    tab: (["timeline", "weekly", "calendar", "payments"].includes(String(s.tab)) ? String(s.tab) : undefined) as Tab | undefined,
  }),
  component: () => (
    <RouteGuard requireAuth requireRole="therapist">
      <AvailabilityPage />
    </RouteGuard>
  ),
});

type Tab = "timeline" | "weekly" | "calendar" | "payments";
type InstapayDraft = { link: string; handle: string; recipientName: string };
type PricingDraft = { pricingMode: PricingMode; price: string; hourly: string; currency: string; sessionMinutes: number };

type BookingLite = {
  id: string;
  status: string;
  startsAt?: string | null;
  endsAt?: string | null;
  childName?: string | null;
  patientUid: string;
  paymentProvider?: string | null;
};

const DAY_MS = 86400_000;

// ─── Data hooks ────────────────────────────────────────────────────────────

function useTherapistSlots(uid: string | undefined) {
  const [slots, setSlots] = React.useState<AvailabilitySlot[]>([]);
  React.useEffect(() => {
    if (!uid || !isFirebaseConfigured || !db) return;
    const since = new Date(Date.now() - 7 * DAY_MS).toISOString();
    const q = query(
      collection(db, "availabilitySlots"),
      where("therapistId", "==", uid),
      where("startsAt", ">=", since),
      orderBy("startsAt", "asc"),
      limit(800),
    );
    return onSnapshot(q, (snap) => {
      setSlots(snap.docs.map((d) => ({ ...(d.data() as AvailabilitySlot), id: d.id })));
    }, (err) => console.error("slots", err));
  }, [uid]);
  return slots;
}

function useTherapistSessions(uid: string | undefined) {
  const [sessions, setSessions] = React.useState<SessionDoc[]>([]);
  React.useEffect(() => {
    if (!uid || !isFirebaseConfigured || !db) return;
    const since = new Date(Date.now() - DAY_MS).toISOString();
    const q = query(
      collection(db, "sessions"),
      where("therapistId", "==", uid),
      where("startsAt", ">=", since),
      orderBy("startsAt", "asc"),
      limit(200),
    );
    return onSnapshot(q, (snap) => {
      setSessions(snap.docs.map((d) => {
        const data = d.data() as SessionDoc;
        return { ...data, id: d.id, startsAt: toIso(data.startsAt) ?? "", endsAt: toIso(data.endsAt) ?? "" };
      }));
    }, (err) => console.error("sessions", err));
  }, [uid]);
  return sessions;
}

function usePendingBookings(uid: string | undefined) {
  const [rows, setRows] = React.useState<BookingLite[]>([]);
  React.useEffect(() => {
    if (!uid || !isFirebaseConfigured || !db) return;
    const q = query(collection(db, "bookings"), where("therapistId", "==", uid), orderBy("createdAt", "desc"), limit(60));
    return onSnapshot(q, (snap) => {
      setRows(snap.docs
        .map((d) => {
          const b = d.data();
          return {
            id: d.id,
            status: b.status,
            startsAt: toIso(b.startsAt),
            endsAt: toIso(b.endsAt),
            childName: b.childName ?? null,
            patientUid: b.patientUid,
            paymentProvider: b.paymentProvider ?? null,
          } as BookingLite;
        })
        .filter((b) => b.status === "awaiting_verification" && b.startsAt && new Date(b.startsAt).getTime() > Date.now() - DAY_MS));
    }, (err) => console.error("bookings", err));
  }, [uid]);
  return rows;
}

// ─── Page ──────────────────────────────────────────────────────────────────

function AvailabilityPage() {
  const { locale } = useI18n();
  const ar = locale === "ar";
  const { user } = useAuth();
  const search = Route.useSearch();
  const nav = Route.useNavigate();
  const [schedule, setSchedule] = React.useState<TherapistSchedule | null>(null);
  const [scheduleLoaded, setScheduleLoaded] = React.useState(false);
  const [instapay, setInstapay] = React.useState<InstapayDraft>({ link: "", handle: "", recipientName: "" });
  const [pricing, setPricing] = React.useState<PricingDraft>({ pricingMode: "per_session", price: "", hourly: "", currency: "EGP", sessionMinutes: 50 });

  const slots = useTherapistSlots(user?.uid);
  const sessions = useTherapistSessions(user?.uid);
  const pending = usePendingBookings(user?.uid);

  React.useEffect(() => {
    if (!user || !isFirebaseConfigured || !db) { setScheduleLoaded(true); return; }
    getDoc(doc(db, "therapists", user.uid)).then((snap) => {
      const data = snap.data() ?? {};
      const ip = data.instapay ?? {};
      setInstapay({ link: ip.link ?? "", handle: ip.handle ?? "", recipientName: ip.recipientName ?? "" });
      setPricing({
        pricingMode: data.pricingMode === "hourly" ? "hourly" : "per_session",
        price: data.pricePerSession ? String(minorToMajor(data.pricePerSession)) : "",
        hourly: data.hourlyRate ? String(minorToMajor(data.hourlyRate)) : "",
        currency: data.currency ?? "EGP",
        sessionMinutes: Number(data.sessionMinutes) || 50,
      });
      if (data.schedule) {
        try { setSchedule({ ...normalizeSchedule(data.schedule), generatedThrough: data.schedule.generatedThrough ?? null }); }
        catch { setSchedule(null); }
      }
    }).catch((err) => console.error("therapist load", err)).finally(() => setScheduleLoaded(true));
  }, [user]);

  const tab: Tab = search.tab ?? (scheduleLoaded && !schedule ? "weekly" : "timeline");
  const setTab = (t: Tab) => void nav({ search: { tab: t }, replace: true });

  const now = Date.now();
  const weekAhead = now + 7 * DAY_MS;
  const upcoming7 = sessions.filter((s) => {
    const t = new Date(s.startsAt).getTime();
    return t >= now - 60 * 60_000 && t < weekAhead && s.status !== "missed";
  }).length;
  const open7 = slots.filter((s) => s.status === "open" && new Date(s.startsAt).getTime() > now && new Date(s.startsAt).getTime() < weekAhead).length;
  const booked7 = slots.filter((s) => s.status === "booked" && new Date(s.startsAt).getTime() > now && new Date(s.startsAt).getTime() < weekAhead).length;
  const utilization = open7 + booked7 > 0 ? Math.round((booked7 / (open7 + booked7)) * 100) : 0;

  const tabs: { id: Tab; label: string; Icon: typeof Clock3 }[] = [
    { id: "timeline", label: ar ? "الجدول الزمني" : "Timeline", Icon: ListChecks },
    { id: "weekly", label: ar ? "ساعات العمل الأسبوعية" : "Weekly hours", Icon: Clock3 },
    { id: "calendar", label: ar ? "تقويم الأسبوع" : "Week calendar", Icon: CalendarDays },
    { id: "payments", label: ar ? "الأسعار والدفع" : "Pricing & payouts", Icon: Wallet },
  ];

  return (
    <SiteShell>
      <section className="mx-auto max-w-6xl px-1 py-6 md:px-4 md:py-10">
        <p className="text-xs font-semibold uppercase tracking-[0.25em] text-ink-muted">{ar ? "معالج" : "Therapist"}</p>
        <h1 className="mt-2 font-display text-4xl">{ar ? "جدولك ومواعيدك" : "Your schedule"}</h1>
        <p className="mt-2 max-w-2xl text-ink-muted">
          {ar
            ? "حدّد ساعات عملك الأسبوعية مرة واحدة، وسيفتح ثيرا المواعيد للحجز تلقائيًا. تابع جلساتك القادمة في الجدول الزمني."
            : "Set your weekly hours once and Thera keeps bookable slots open automatically. Follow your upcoming sessions on the timeline."}
        </p>

        {scheduleLoaded && !schedule && (
          <div className="mt-5 flex items-start gap-3 rounded-2xl border border-amber-400/50 bg-amber-100/60 p-4 text-sm dark:bg-amber-500/10">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" />
            <p>
              {ar
                ? "لم تحدّد ساعات عملك بعد، لذلك لا يستطيع المرضى حجز مواعيد معك. اضبطها في تبويب «ساعات العمل الأسبوعية»."
                : "You haven't set weekly hours yet, so patients can't book you. Set them in the “Weekly hours” tab."}
            </p>
          </div>
        )}

        <div className="mt-6 grid grid-cols-2 gap-3 md:grid-cols-4">
          <Stat label={ar ? "جلسات خلال ٧ أيام" : "Sessions · next 7 days"} value={String(upcoming7)} />
          <Stat label={ar ? "مواعيد متاحة · ٧ أيام" : "Open slots · next 7 days"} value={String(open7)} />
          <Stat label={ar ? "ساعات أسبوعيًا" : "Hours / week"} value={schedule ? String(weeklyHoursPerWeek(schedule.weekly)) : "—"} />
          <Stat label={ar ? "نسبة الإشغال" : "Utilization"} value={`${utilization}%`} />
        </div>

        <div role="tablist" className="mt-8 flex gap-1 overflow-x-auto rounded-2xl border border-border/70 bg-muted/40 p-1">
          {tabs.map(({ id, label, Icon }) => (
            <button
              key={id}
              role="tab"
              type="button"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={`inline-flex shrink-0 items-center gap-2 rounded-xl px-4 py-2.5 text-sm font-semibold transition-colors ${tab === id ? "bg-card text-ink shadow-sm" : "text-ink-muted hover:text-ink"}`}
            >
              <Icon className="h-4 w-4" /> {label}
            </button>
          ))}
        </div>

        <div className="mt-6">
          {tab === "timeline" && <TimelineTab sessions={sessions} slots={slots} pending={pending} />}
          {tab === "weekly" && (
            <WeeklyTab
              initial={schedule}
              onSaved={(s) => setSchedule(s)}
            />
          )}
          {tab === "calendar" && <CalendarTab slots={slots} slotMinutes={schedule?.slotMinutes ?? 60} />}
          {tab === "payments" && (
            <div className="space-y-6">
              <PricingCard initial={pricing} slotMinutes={schedule?.slotMinutes ?? 60} onSaved={setPricing} />
              <PaymentsTab initial={instapay} />
            </div>
          )}
        </div>
      </section>
    </SiteShell>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-3xl border border-border/70 bg-card p-4 shadow-soft md:p-5">
      <p className="text-[11px] uppercase tracking-wider text-ink-muted">{label}</p>
      <p className="mt-2 font-display text-3xl tabular-nums">{value}</p>
    </div>
  );
}

// ─── Timeline ──────────────────────────────────────────────────────────────

function sessionPhase(s: SessionDoc, now: number): "live" | "soon" | "upcoming" | "done" | "missed" {
  const start = new Date(s.startsAt).getTime();
  const end = s.endsAt ? new Date(s.endsAt).getTime() : start + 50 * 60_000;
  if (s.status === "missed") return "missed";
  if (s.status === "ended" || now > end + 15 * 60_000) return "done";
  if (now >= start - 10 * 60_000 && now <= end) return "live";
  if (start - now < 60 * 60_000) return "soon";
  return "upcoming";
}

function TimelineTab({ sessions, slots, pending }: { sessions: SessionDoc[]; slots: AvailabilitySlot[]; pending: BookingLite[] }) {
  const { locale } = useI18n();
  const ar = locale === "ar";
  const [now, setNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    const id = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const dayFmt = new Intl.DateTimeFormat(ar ? "ar-EG" : "en-US", { weekday: "long", day: "numeric", month: "short" });
  const timeFmt = new Intl.DateTimeFormat(ar ? "ar-EG" : "en-US", { hour: "numeric", minute: "2-digit" });

  const days = React.useMemo(() => {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    return Array.from({ length: 14 }, (_, i) => {
      const d = new Date(start.getTime() + i * DAY_MS);
      // Correct for DST shifts so each bucket starts at local midnight.
      d.setHours(0, 0, 0, 0);
      return d;
    });
  }, [now]);

  const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
  const sessionsByDay = new Map<string, SessionDoc[]>();
  for (const s of sessions) {
    if (!s.startsAt) continue;
    const k = dayKey(new Date(s.startsAt));
    sessionsByDay.set(k, [...(sessionsByDay.get(k) ?? []), s]);
  }
  const pendingByDay = new Map<string, BookingLite[]>();
  for (const b of pending) {
    const k = dayKey(new Date(b.startsAt!));
    pendingByDay.set(k, [...(pendingByDay.get(k) ?? []), b]);
  }
  const openByDay = new Map<string, number>();
  for (const s of slots) {
    if (s.status !== "open" || new Date(s.startsAt).getTime() < now) continue;
    const k = dayKey(new Date(s.startsAt));
    openByDay.set(k, (openByDay.get(k) ?? 0) + 1);
  }

  const total = sessions.filter((s) => new Date(s.startsAt).getTime() >= days[0].getTime()).length;

  return (
    <div className="space-y-3">
      {total === 0 && pending.length === 0 && (
        <div className="rounded-3xl border border-dashed border-border bg-card p-8 text-center">
          <CalendarDays className="mx-auto h-8 w-8 text-ink-muted" />
          <p className="mt-3 font-semibold">{ar ? "لا توجد جلسات محجوزة خلال الأسبوعين القادمين" : "No booked sessions in the next two weeks"}</p>
          <p className="mt-1 text-sm text-ink-muted">
            {ar ? "تأكد من ضبط ساعات عملك حتى يتمكن المرضى من الحجز." : "Make sure your weekly hours are set so patients can book you."}
          </p>
        </div>
      )}
      {days.map((d, idx) => {
        const k = dayKey(d);
        const list = (sessionsByDay.get(k) ?? []).sort((a, b) => a.startsAt.localeCompare(b.startsAt));
        const pend = pendingByDay.get(k) ?? [];
        const open = openByDay.get(k) ?? 0;
        const isToday = idx === 0;
        if (!isToday && list.length === 0 && pend.length === 0 && open === 0) return null;
        return (
          <div key={k} className={`rounded-3xl border bg-card p-4 shadow-soft md:p-5 ${isToday ? "border-ink/30" : "border-border/70"}`}>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="font-display text-xl" suppressHydrationWarning>
                {isToday ? (ar ? "اليوم · " : "Today · ") : idx === 1 ? (ar ? "غدًا · " : "Tomorrow · ") : ""}
                {dayFmt.format(d)}
              </h3>
              <span className="rounded-full bg-mint/40 px-3 py-1 text-xs font-semibold">
                {open} {ar ? "موعد متاح" : open === 1 ? "open slot" : "open slots"}
              </span>
            </div>
            {list.length === 0 && pend.length === 0 ? (
              <p className="mt-3 text-sm text-ink-muted">{ar ? "لا جلسات محجوزة." : "No sessions booked."}</p>
            ) : (
              <ol className="relative mt-4 space-y-3 border-s border-border ps-5">
                {list.map((s) => {
                  const phase = sessionPhase(s, now);
                  const who = s.childName
                    ? `${s.childName}${s.patientName ? ` (${ar ? "ولي الأمر" : "parent"}: ${s.patientName})` : ""}`
                    : s.patientName || `${ar ? "عميل" : "Client"} · ${s.patientUid.slice(0, 6)}`;
                  const badge: Record<typeof phase, { text: string; cls: string }> = {
                    live: { text: ar ? "الآن" : "Live now", cls: "bg-emerald-500 text-white" },
                    soon: { text: ar ? "قريبًا" : "Starting soon", cls: "bg-amber-300 text-ink" },
                    upcoming: { text: ar ? "مؤكدة" : "Confirmed", cls: "bg-lavender/70 text-ink" },
                    done: { text: ar ? "انتهت" : "Completed", cls: "bg-muted text-ink-muted" },
                    missed: { text: ar ? "فائتة" : "Missed", cls: "bg-destructive/15 text-destructive" },
                  };
                  return (
                    <li key={s.id} className="relative">
                      <span className={`absolute -start-[1.65rem] top-2 h-3 w-3 rounded-full border-2 border-card ${phase === "live" ? "bg-emerald-500" : phase === "done" ? "bg-muted-foreground/40" : "bg-ink"}`} />
                      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl bg-muted/50 p-3">
                        <div className="min-w-0">
                          <p className="text-sm font-semibold tabular-nums" suppressHydrationWarning>
                            {timeFmt.format(new Date(s.startsAt))}
                            {s.endsAt ? ` – ${timeFmt.format(new Date(s.endsAt))}` : ""}
                          </p>
                          <p className="truncate text-sm text-ink-muted">{who}</p>
                        </div>
                        <div className="flex items-center gap-2">
                          <span className={`rounded-full px-2.5 py-1 text-[11px] font-semibold ${badge[phase].cls}`}>{badge[phase].text}</span>
                          <Link
                            to="/dashboard/$role/sessions/$id"
                            params={{ role: "therapist", id: s.id }}
                            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-xs font-semibold ${phase === "live" || phase === "soon" ? "bg-ink text-cream" : "border border-border bg-card"}`}
                          >
                            <Video className="h-3.5 w-3.5" />
                            {phase === "live" || phase === "soon" ? (ar ? "انضم" : "Join") : (ar ? "التفاصيل" : "Details")}
                          </Link>
                        </div>
                      </div>
                    </li>
                  );
                })}
                {pend.map((b) => (
                  <li key={b.id} className="relative">
                    <span className="absolute -start-[1.65rem] top-2 h-3 w-3 rounded-full border-2 border-card bg-amber-400" />
                    <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-amber-300/60 bg-amber-50 p-3 dark:bg-amber-500/10">
                      <div>
                        <p className="text-sm font-semibold tabular-nums" suppressHydrationWarning>{timeFmt.format(new Date(b.startsAt!))}</p>
                        <p className="text-sm text-ink-muted">{ar ? "بانتظار تأكيد تحويل InstaPay" : "InstaPay transfer awaiting your review"}</p>
                      </div>
                      <Link to="/dashboard/$role/instapay" params={{ role: "therapist" }} className="rounded-full bg-ink px-3.5 py-1.5 text-xs font-semibold text-cream">
                        {ar ? "مراجعة" : "Review"}
                      </Link>
                    </div>
                  </li>
                ))}
              </ol>
            )}
          </div>
        );
      })}
      <div className="flex justify-end">
        <Link to="/dashboard/$role/sessions" params={{ role: "therapist" }} className="text-sm font-semibold underline underline-offset-4">
          {ar ? "كل الجلسات (السابقة والقادمة)" : "All sessions (past & upcoming)"}
        </Link>
      </div>
    </div>
  );
}

// ─── Weekly hours ──────────────────────────────────────────────────────────

function WeeklyTab({ initial, onSaved }: { initial: TherapistSchedule | null; onSaved: (s: TherapistSchedule) => void }) {
  const { locale } = useI18n();
  const ar = locale === "ar";
  const { user } = useAuth();
  const browserTz = typeof Intl !== "undefined" ? Intl.DateTimeFormat().resolvedOptions().timeZone : "Africa/Cairo";
  const [draft, setDraft] = React.useState<TherapistSchedule>(() => initial ?? defaultSchedule(browserTz || "Africa/Cairo"));
  const [saving, setSaving] = React.useState(false);
  const [dirty, setDirty] = React.useState(!initial);
  const [blockInput, setBlockInput] = React.useState("");

  React.useEffect(() => { if (initial) { setDraft(initial); setDirty(false); } }, [initial]);

  const update = (fn: (d: TherapistSchedule) => TherapistSchedule) => { setDraft((d) => fn(d)); setDirty(true); };

  const errors = React.useMemo(() => {
    const out: Partial<Record<WeekdayKey, string>> = {};
    for (const k of WEEKDAY_ORDER) {
      const ranges = [...(draft.weekly[k] ?? [])].sort((a, b) => toMinutes(a.start) - toMinutes(b.start));
      for (let i = 0; i < ranges.length; i++) {
        const r = ranges[i];
        if (!(toMinutes(r.end) > toMinutes(r.start))) out[k] = ar ? "وقت النهاية يجب أن يكون بعد البداية" : "End time must be after start time";
        else if (toMinutes(r.end) - toMinutes(r.start) < draft.slotMinutes) out[k] = ar ? "الفترة أقصر من مدة الجلسة" : "Range is shorter than one session";
        if (i > 0 && toMinutes(r.start) < toMinutes(ranges[i - 1].end)) out[k] = ar ? "الفترات متداخلة" : "Ranges overlap";
      }
    }
    return out;
  }, [draft, ar]);
  const hasErrors = Object.keys(errors).length > 0;

  const preview = React.useMemo(() => {
    try { return expandSchedule(normalizeSchedule(draft)).length; } catch { return 0; }
  }, [draft]);

  function setDay(k: WeekdayKey, ranges: TimeRange[]) {
    update((d) => {
      const weekly = { ...d.weekly };
      if (ranges.length) weekly[k] = ranges; else delete weekly[k];
      return { ...d, weekly };
    });
  }

  function copyToWorkdays(from: WeekdayKey) {
    const src = draft.weekly[from] ?? [];
    update((d) => {
      const weekly = { ...d.weekly };
      for (const k of WEEKDAY_ORDER) if (k !== from && (weekly[k]?.length ?? 0) > 0) weekly[k] = src.map((r) => ({ ...r }));
      return { ...d, weekly };
    });
    toast.success(ar ? "تم النسخ إلى أيام العمل الأخرى" : "Copied to your other working days");
  }

  async function save() {
    if (!user || hasErrors) return;
    setSaving(true);
    try {
      const token = await user.getIdToken();
      const res = await fetch("/api/availability/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ schedule: draft }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string; created?: number; removed?: number; schedule?: TherapistSchedule; generatedThrough?: string };
      if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
      const saved = { ...(data.schedule ?? draft), generatedThrough: data.generatedThrough ?? null };
      onSaved(saved);
      setDirty(false);
      toast.success(
        ar
          ? `تم الحفظ. أُضيف ${data.created ?? 0} موعدًا وأُزيل ${data.removed ?? 0}.`
          : `Saved. ${data.created ?? 0} slots added, ${data.removed ?? 0} removed.`,
      );
    } catch (err) {
      console.error("schedule save", err);
      toast.error(ar ? "تعذّر حفظ الجدول. حاول مرة أخرى." : "Couldn't save your schedule. Please try again.");
    } finally {
      setSaving(false);
    }
  }

  const tzOptions = Array.from(new Set([draft.timezone, browserTz, ...COMMON_TIMEZONES].filter(Boolean)));

  return (
    <div className="grid gap-6 lg:grid-cols-3">
      <div className="space-y-3 lg:col-span-2">
        {WEEKDAY_ORDER.map((k) => {
          const ranges = draft.weekly[k] ?? [];
          const on = ranges.length > 0;
          const label = WEEKDAY_LABELS[k];
          return (
            <div key={k} className="rounded-3xl border border-border/70 bg-card p-4 shadow-soft">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <label className="flex cursor-pointer items-center gap-3">
                  <input
                    type="checkbox"
                    className="peer sr-only"
                    checked={on}
                    onChange={(e) => setDay(k, e.target.checked ? [{ start: "10:00", end: "14:00" }] : [])}
                  />
                  <span className={`relative h-6 w-11 rounded-full transition-colors ${on ? "bg-ink" : "bg-muted"} peer-focus-visible:ring-2 peer-focus-visible:ring-ink/40`}>
                    <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-card shadow transition-all ${on ? "start-[1.375rem]" : "start-0.5"}`} />
                  </span>
                  <span className="font-semibold">{ar ? label.ar : label.en}</span>
                </label>
                {on ? (
                  <div className="flex gap-2">
                    <button type="button" onClick={() => copyToWorkdays(k)} className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1.5 text-xs font-semibold hover:bg-muted">
                      <Copy className="h-3.5 w-3.5" /> {ar ? "نسخ لباقي الأيام" : "Copy to other days"}
                    </button>
                    <button
                      type="button"
                      onClick={() => setDay(k, [...ranges, { start: ranges.at(-1)?.end ?? "17:00", end: addMinutes(ranges.at(-1)?.end ?? "17:00", 180) }])}
                      className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1.5 text-xs font-semibold hover:bg-muted"
                    >
                      <Plus className="h-3.5 w-3.5" /> {ar ? "فترة" : "Range"}
                    </button>
                  </div>
                ) : (
                  <span className="text-sm text-ink-muted">{ar ? "إجازة" : "Unavailable"}</span>
                )}
              </div>
              {on && (
                <div className="mt-3 space-y-2">
                  {ranges.map((r, i) => (
                    <div key={i} className="flex flex-wrap items-center gap-2">
                      <input
                        type="time" step={900} value={r.start}
                        aria-label={ar ? "من" : "From"}
                        onChange={(e) => setDay(k, ranges.map((x, j) => (j === i ? { ...x, start: e.target.value } : x)))}
                        className="rounded-xl border border-border bg-background px-3 py-2 text-sm tabular-nums"
                      />
                      <span className="text-ink-muted">→</span>
                      <input
                        type="time" step={900} value={r.end}
                        aria-label={ar ? "إلى" : "To"}
                        onChange={(e) => setDay(k, ranges.map((x, j) => (j === i ? { ...x, end: e.target.value } : x)))}
                        className="rounded-xl border border-border bg-background px-3 py-2 text-sm tabular-nums"
                      />
                      <span className="text-xs text-ink-muted">
                        {Math.max(0, Math.floor((toMinutes(r.end) - toMinutes(r.start)) / draft.slotMinutes))} {ar ? "جلسة" : "sessions"}
                      </span>
                      <button
                        type="button"
                        aria-label={ar ? "حذف الفترة" : "Remove range"}
                        onClick={() => setDay(k, ranges.filter((_, j) => j !== i))}
                        className="ms-auto grid h-8 w-8 place-items-center rounded-full text-ink-muted hover:bg-muted hover:text-destructive"
                      >
                        <Trash2 className="h-4 w-4" />
                      </button>
                    </div>
                  ))}
                  {errors[k] && <p className="text-xs text-destructive">{errors[k]}</p>}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <aside className="space-y-4">
        <div className="space-y-4 rounded-3xl border border-border/70 bg-card p-5 shadow-soft">
          <h3 className="font-display text-xl">{ar ? "الإعدادات" : "Settings"}</h3>
          <SelectField label={ar ? "المنطقة الزمنية" : "Time zone"} value={draft.timezone} onChange={(v) => update((d) => ({ ...d, timezone: v }))}
            options={tzOptions.map((tz) => ({ value: tz, label: tz.replace(/_/g, " ") }))} />
          <SelectField label={ar ? "مدة الموعد (شاملة الاستراحة)" : "Slot length (incl. break)"} value={String(draft.slotMinutes)}
            onChange={(v) => update((d) => ({ ...d, slotMinutes: Number(v) }))}
            options={SLOT_MINUTE_OPTIONS.map((m) => ({ value: String(m), label: `${m} ${ar ? "دقيقة" : "min"}` }))} />
          <SelectField label={ar ? "فتح الحجز لمدة" : "Open booking for"} value={String(draft.horizonDays)}
            onChange={(v) => update((d) => ({ ...d, horizonDays: Number(v) }))}
            options={HORIZON_OPTIONS.map((n) => ({ value: String(n), label: `${n / 7} ${ar ? "أسابيع" : "weeks"}` }))} />
          <SelectField label={ar ? "أقل مدة قبل الحجز" : "Minimum notice"} value={String(draft.minNoticeHours)}
            onChange={(v) => update((d) => ({ ...d, minNoticeHours: Number(v) }))}
            options={NOTICE_OPTIONS.map((n) => ({ value: String(n), label: n === 0 ? (ar ? "بدون" : "None") : `${n} ${ar ? "ساعة" : "hours"}` }))} />
        </div>

        <div className="rounded-3xl border border-border/70 bg-card p-5 shadow-soft">
          <h3 className="flex items-center gap-2 font-display text-xl"><CalendarX2 className="h-5 w-5" /> {ar ? "أيام الإجازة" : "Days off"}</h3>
          <p className="mt-1 text-xs text-ink-muted">{ar ? "لن تُفتح مواعيد في هذه الأيام." : "No slots will open on these dates."}</p>
          <div className="mt-3 flex gap-2">
            <input type="date" value={blockInput} min={new Date().toISOString().slice(0, 10)} onChange={(e) => setBlockInput(e.target.value)}
              className="min-w-0 flex-1 rounded-xl border border-border bg-background px-3 py-2 text-sm" />
            <button type="button" disabled={!blockInput}
              onClick={() => { update((d) => ({ ...d, blockedDates: Array.from(new Set([...(d.blockedDates ?? []), blockInput])).sort() })); setBlockInput(""); }}
              className="rounded-xl bg-ink px-3 py-2 text-sm font-semibold text-cream disabled:opacity-40">
              {ar ? "إضافة" : "Add"}
            </button>
          </div>
          {(draft.blockedDates ?? []).length > 0 && (
            <div className="mt-3 flex flex-wrap gap-2">
              {(draft.blockedDates ?? []).map((d) => (
                <button key={d} type="button"
                  onClick={() => update((s) => ({ ...s, blockedDates: (s.blockedDates ?? []).filter((x) => x !== d) }))}
                  className="inline-flex items-center gap-1 rounded-full bg-muted px-3 py-1 text-xs font-semibold hover:bg-destructive/10"
                  title={ar ? "إزالة" : "Remove"}>
                  {d} ×
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="rounded-3xl border border-border/70 bg-cream p-5">
          <p className="text-sm">
            {ar ? "سيُفتح " : "This opens "}
            <strong className="tabular-nums">{preview}</strong>
            {ar ? ` موعدًا للحجز خلال ${draft.horizonDays / 7} أسابيع (${weeklyHoursPerWeek(draft.weekly)} ساعة أسبوعيًا).` : ` bookable slots over ${draft.horizonDays / 7} weeks (${weeklyHoursPerWeek(draft.weekly)} h/week).`}
          </p>
          <p className="mt-2 text-xs text-ink-muted">
            {ar ? "المواعيد المحجوزة لا تتأثر بأي تعديل." : "Booked sessions are never affected by changes here."}
          </p>
          <button
            type="button"
            onClick={() => void save()}
            disabled={saving || hasErrors || (!dirty && !!initial)}
            className="mt-4 inline-flex w-full items-center justify-center gap-2 rounded-full bg-ink px-5 py-3 text-sm font-semibold text-cream disabled:opacity-50"
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : !dirty && initial ? <Check className="h-4 w-4" /> : null}
            {!dirty && initial ? (ar ? "محفوظ" : "Saved") : (ar ? "حفظ ونشر المواعيد" : "Save & publish slots")}
          </button>
        </div>
      </aside>
    </div>
  );
}

function addMinutes(hhmm: string, mins: number) {
  const t = Math.min(23 * 60 + 45, toMinutes(hhmm) + mins);
  return `${String(Math.floor(t / 60)).padStart(2, "0")}:${String(t % 60).padStart(2, "0")}`;
}

function SelectField({ label, value, onChange, options }: {
  label: string; value: string; onChange: (v: string) => void; options: { value: string; label: string }[];
}) {
  return (
    <label className="block">
      <span className="text-xs font-medium uppercase tracking-wider text-ink-muted">{label}</span>
      <select value={value} onChange={(e) => onChange(e.target.value)} className="mt-1.5 w-full rounded-xl border border-border bg-background px-3 py-2.5 text-sm">
        {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
    </label>
  );
}

// ─── Week calendar (one-off changes) ───────────────────────────────────────

const HOURS = Array.from({ length: 16 }, (_, i) => i + 7); // 07:00 → 22:00

function startOfWeek(d: Date): Date {
  const x = new Date(d);
  const day = (x.getDay() + 1) % 7; // weeks start on Saturday
  x.setDate(x.getDate() - day);
  x.setHours(0, 0, 0, 0);
  return x;
}

function CalendarTab({ slots, slotMinutes }: { slots: AvailabilitySlot[]; slotMinutes: number }) {
  const { locale } = useI18n();
  const ar = locale === "ar";
  const { user } = useAuth();
  const [weekStart, setWeekStart] = React.useState(() => startOfWeek(new Date()));
  const [busyCell, setBusyCell] = React.useState<string | null>(null);

  const days = Array.from({ length: 7 }, (_, i) => {
    const d = new Date(weekStart);
    d.setDate(weekStart.getDate() + i);
    return d;
  });

  const cellKey = (d: Date, h: number) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}-${h}`;
  const byCell = React.useMemo(() => {
    const m = new Map<string, AvailabilitySlot[]>();
    for (const s of slots) {
      const d = new Date(s.startsAt);
      const k = cellKey(d, d.getHours());
      m.set(k, [...(m.get(k) ?? []), s]);
    }
    return m;
  }, [slots]);

  async function toggle(day: Date, hour: number) {
    if (!user || !db) return;
    const k = cellKey(day, hour);
    const cell = byCell.get(k) ?? [];
    const start = new Date(day);
    start.setHours(hour, 0, 0, 0);
    if (start.getTime() < Date.now()) return;
    if (cell.some((s) => s.status === "booked" || s.status === "locked")) {
      toast.error(ar ? "هذا الموعد محجوز أو قيد الدفع." : "This slot is booked or being paid for.");
      return;
    }
    setBusyCell(k);
    try {
      const openOnes = cell.filter((s) => s.status === "open");
      if (openOnes.length > 0) {
        // Close: weekly slots are marked closed (so the generator won't recreate
        // them); manual ones are simply removed.
        await Promise.all(openOnes.map((s) => s.source === "weekly"
          ? updateDoc(doc(db!, "availabilitySlots", s.id), { status: "closed", updatedAt: new Date().toISOString() })
          : deleteDoc(doc(db!, "availabilitySlots", s.id))));
      } else if (cell.some((s) => s.status === "closed")) {
        await Promise.all(cell.filter((s) => s.status === "closed").map((s) =>
          updateDoc(doc(db!, "availabilitySlots", s.id), { status: "open", updatedAt: new Date().toISOString() })));
      } else {
        const iso = start.toISOString();
        const id = slotDocId(user.uid, iso);
        await setDoc(doc(db, "availabilitySlots", id), {
          id,
          therapistId: user.uid,
          startsAt: iso,
          endsAt: new Date(start.getTime() + slotMinutes * 60_000).toISOString(),
          status: "open",
          source: "manual",
          lockedAt: null, lockedBy: null, bookingId: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
      }
    } catch (err) {
      console.error("slot toggle", err);
      toast.error(ar ? "تعذّر تحديث الموعد." : "Couldn't update that slot.");
    } finally {
      setBusyCell(null);
    }
  }

  const headFmt = new Intl.DateTimeFormat(ar ? "ar-EG" : "en-US", { weekday: "short", day: "numeric" });
  const rangeFmt = new Intl.DateTimeFormat(ar ? "ar-EG" : "en-US", { dateStyle: "medium" });
  const now = Date.now();

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <button type="button" onClick={() => setWeekStart((w) => new Date(w.getTime() - 7 * DAY_MS))}
            className="grid h-9 w-9 place-items-center rounded-full border border-border bg-card hover:bg-muted" aria-label={ar ? "الأسبوع السابق" : "Previous week"}>
            <ChevronLeft className="h-4 w-4 rtl:rotate-180" />
          </button>
          <button type="button" onClick={() => setWeekStart(startOfWeek(new Date()))} className="rounded-full border border-border bg-card px-3 py-2 text-xs font-semibold hover:bg-muted">
            {ar ? "هذا الأسبوع" : "This week"}
          </button>
          <button type="button" onClick={() => setWeekStart((w) => new Date(w.getTime() + 7 * DAY_MS))}
            className="grid h-9 w-9 place-items-center rounded-full border border-border bg-card hover:bg-muted" aria-label={ar ? "الأسبوع التالي" : "Next week"}>
            <ChevronRight className="h-4 w-4 rtl:rotate-180" />
          </button>
          <span className="ms-2 text-sm text-ink-muted" suppressHydrationWarning>
            {rangeFmt.format(days[0])} – {rangeFmt.format(days[6])}
          </span>
        </div>
        <div className="flex flex-wrap gap-3 text-xs text-ink-muted">
          <Legend cls="bg-mint/70" label={ar ? "متاح" : "Open"} />
          <Legend cls="bg-lavender/80" label={ar ? "محجوز" : "Booked"} />
          <Legend cls="bg-amber-300/80" label={ar ? "قيد الدفع" : "Payment pending"} />
          <Legend cls="bg-muted" label={ar ? "مغلق" : "Closed"} />
        </div>
      </div>
      <p className="mt-3 text-xs text-ink-muted">
        {ar
          ? "اضغط على خانة لفتح أو إغلاق موعد لمرة واحدة (بتوقيت جهازك). للتغييرات الدائمة استخدم «ساعات العمل الأسبوعية»."
          : "Tap a cell to open or close a one-off slot (in your device's time). For permanent changes use “Weekly hours”."}
      </p>

      <div className="mt-4 overflow-x-auto rounded-3xl border border-border/70 bg-card p-2 md:p-4">
        <table className="w-full min-w-[680px] border-separate border-spacing-1">
          <thead>
            <tr>
              <th className="w-14" />
              {days.map((d) => (
                <th key={d.toISOString()} className={`text-xs font-semibold uppercase tracking-wider ${d.toDateString() === new Date().toDateString() ? "text-ink" : "text-ink-muted"}`} suppressHydrationWarning>
                  {headFmt.format(d)}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {HOURS.map((h) => (
              <tr key={h}>
                <td className="pe-2 text-end align-middle text-xs tabular-nums text-ink-muted">{String(h).padStart(2, "0")}:00</td>
                {days.map((d) => {
                  const k = cellKey(d, h);
                  const cell = byCell.get(k) ?? [];
                  const start = new Date(d); start.setHours(h, 0, 0, 0);
                  const past = start.getTime() < now;
                  const booked = cell.some((s) => s.status === "booked");
                  const locked = cell.some((s) => s.status === "locked");
                  const open = cell.filter((s) => s.status === "open").length;
                  const cls = booked ? "bg-lavender/80" : locked ? "bg-amber-300/70" : open ? "bg-mint/70 hover:bg-mint" : "bg-muted/60 hover:bg-lavender/30";
                  return (
                    <td key={k} className="p-0">
                      <button
                        type="button"
                        disabled={past || booked || locked || busyCell === k}
                        onClick={() => void toggle(d, h)}
                        className={`grid h-9 w-full place-items-center rounded-md text-[11px] font-semibold transition-colors disabled:cursor-not-allowed ${cls} ${past ? "opacity-40" : ""}`}
                        title={booked ? "booked" : locked ? "locked" : open ? "open" : "closed"}
                      >
                        {busyCell === k ? <Loader2 className="h-3 w-3 animate-spin" /> : booked ? <CircleDot className="h-3 w-3" /> : open > 1 ? `×${open}` : open ? "•" : ""}
                      </button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function Legend({ cls, label }: { cls: string; label: string }) {
  return <span className="inline-flex items-center gap-1.5"><span className={`h-3 w-3 rounded ${cls}`} /> {label}</span>;
}

// ─── Pricing ───────────────────────────────────────────────────────────────

const SESSION_MINUTE_CHOICES = [30, 45, 50, 60, 75, 80, 90];

function PricingCard({ initial, slotMinutes, onSaved }: { initial: PricingDraft; slotMinutes: number; onSaved: (p: PricingDraft) => void }) {
  const { locale } = useI18n();
  const ar = locale === "ar";
  const { user } = useAuth();
  const [draft, setDraft] = React.useState<PricingDraft>(initial);
  const [saving, setSaving] = React.useState(false);
  const [saved, setSaved] = React.useState(false);
  React.useEffect(() => setDraft(initial), [initial]);

  const lengths = SESSION_MINUTE_CHOICES.filter((m) => m <= slotMinutes);
  const fields = {
    pricingMode: draft.pricingMode,
    hourlyRate: majorToMinor(Number(draft.hourly) || 0),
    pricePerSession: majorToMinor(Number(draft.price) || 0),
    sessionMinutes: draft.sessionMinutes,
  };
  const perSession = effectiveSessionPrice(fields);
  const amount = Number(draft.pricingMode === "hourly" ? draft.hourly : draft.price);
  const invalid = !amount || amount < 50;
  const set = <K extends keyof PricingDraft>(k: K, v: PricingDraft[K]) => setDraft((d) => ({ ...d, [k]: v }));

  async function save() {
    if (!user || invalid) return;
    setSaving(true);
    try {
      if (isFirebaseConfigured && db) {
        await updateDoc(doc(db, "therapists", user.uid), {
          pricingMode: draft.pricingMode,
          hourlyRate: draft.pricingMode === "hourly" ? fields.hourlyRate : null,
          pricePerSession: perSession,
          currency: draft.currency,
          sessionMinutes: draft.sessionMinutes,
        });
      }
      onSaved({ ...draft, price: String(minorToMajor(perSession)) });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
      toast.success(ar ? "تم تحديث الأسعار. تُطبّق على الحجوزات الجديدة." : "Pricing updated. It applies to new bookings.");
    } catch (err) {
      console.error("pricing save", err);
      toast.error(ar ? "تعذّر الحفظ." : "Couldn't save.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="rounded-3xl border border-border/70 bg-card p-6 shadow-soft">
      <div className="flex items-center gap-3">
        <span className="grid h-9 w-9 place-items-center rounded-xl bg-mint/50"><Tag className="h-4 w-4" /></span>
        <div>
          <h2 className="font-display text-2xl">{ar ? "الأسعار" : "Pricing"}</h2>
          <p className="text-xs text-ink-muted">{ar ? "اختر سعرًا ثابتًا لكل جلسة أو سعرًا بالساعة يُحسب حسب مدة الجلسة." : "Charge a fixed price per session, or an hourly rate prorated to your session length."}</p>
        </div>
      </div>

      <div className="mt-5 grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label={ar ? "طريقة التسعير" : "Pricing mode"}>
        {([
          ["per_session", ar ? "سعر ثابت للجلسة" : "Per session", ar ? "سعر واحد لكل جلسة." : "One price for every session."],
          ["hourly", ar ? "بالساعة" : "Hourly", ar ? "يُحسب السعر حسب مدة الجلسة." : "Price follows the session length."],
        ] as const).map(([id, title, sub]) => (
          <button key={id} type="button" role="radio" aria-checked={draft.pricingMode === id} onClick={() => set("pricingMode", id)}
            className={`rounded-2xl border p-4 text-start transition-colors ${draft.pricingMode === id ? "border-ink bg-ink text-cream" : "border-border bg-background hover:bg-muted"}`}>
            <span className="block text-sm font-semibold">{title}</span>
            <span className={`block text-xs ${draft.pricingMode === id ? "text-cream/80" : "text-ink-muted"}`}>{sub}</span>
          </button>
        ))}
      </div>

      <div className="mt-5 grid gap-4 md:grid-cols-3">
        <label className="block">
          <span className="text-xs font-medium uppercase tracking-wider text-ink-muted">
            {draft.pricingMode === "hourly" ? (ar ? "السعر بالساعة" : "Hourly rate") : (ar ? "سعر الجلسة" : "Session price")}
          </span>
          <input type="number" inputMode="numeric" min={50} step={10}
            value={draft.pricingMode === "hourly" ? draft.hourly : draft.price}
            onChange={(e) => set(draft.pricingMode === "hourly" ? "hourly" : "price", e.target.value)}
            placeholder={draft.pricingMode === "hourly" ? "900" : "800"}
            aria-invalid={invalid}
            className="mt-1.5 w-full rounded-xl border border-border bg-background px-3 py-2.5 text-sm" />
        </label>
        <SelectField label={ar ? "العملة" : "Currency"} value={draft.currency} onChange={(v) => set("currency", v)}
          options={["EGP", "SAR", "AED", "USD"].map((c) => ({ value: c, label: c }))} />
        <SelectField label={ar ? "مدة الجلسة" : "Session length"} value={String(draft.sessionMinutes)}
          onChange={(v) => set("sessionMinutes", Number(v))}
          options={(lengths.includes(draft.sessionMinutes) ? lengths : [...lengths, draft.sessionMinutes].sort((a, b) => a - b))
            .map((m) => ({ value: String(m), label: `${m} ${ar ? "دقيقة" : "min"}` }))} />
      </div>
      <p className="mt-2 text-xs text-ink-muted">
        {ar ? `مواعيدك مدتها ${slotMinutes} دقيقة (من «ساعات العمل الأسبوعية»)، لذا يجب ألا تتجاوز الجلسة ذلك.` : `Your slots are ${slotMinutes} minutes (set in Weekly hours), so sessions can't be longer than that.`}
      </p>

      <div className="mt-5 flex flex-col gap-3 rounded-2xl bg-muted/50 p-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="text-sm">
          <p className="text-xs font-semibold uppercase tracking-wider text-ink-muted">{ar ? "ما يراه المرضى" : "Patients will see"}</p>
          <p className="mt-1 font-display text-2xl">
            {invalid ? "—" : priceLabel(perSession, draft.currency, locale)}
            <span className="ms-1 text-sm font-normal text-ink-muted">/ {draft.sessionMinutes} {ar ? "دقيقة" : "min"}</span>
          </p>
          {draft.pricingMode === "hourly" && !invalid && (
            <p className="text-xs text-ink-muted">{priceLabel(fields.hourlyRate, draft.currency, locale)} {ar ? "بالساعة" : "per hour"} × {draft.sessionMinutes}/60</p>
          )}
        </div>
        <button type="button" onClick={() => void save()} disabled={saving || invalid}
          className="inline-flex items-center justify-center gap-2 rounded-full bg-ink px-5 py-2.5 text-sm font-semibold text-cream disabled:opacity-50">
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : saved ? <Check className="h-4 w-4" /> : null}
          {saved ? (ar ? "محفوظ" : "Saved") : (ar ? "حفظ الأسعار" : "Save pricing")}
        </button>
      </div>
      {invalid && (
        <p className="mt-2 text-xs text-destructive">{ar ? "أدخل سعرًا لا يقل عن ٥٠." : "Enter a price of at least 50."}</p>
      )}
    </div>
  );
}

// ─── Payout settings (InstaPay) ────────────────────────────────────────────

function PaymentsTab({ initial }: { initial: InstapayDraft }) {
  const { locale } = useI18n();
  const ar = locale === "ar";
  const { user } = useAuth();
  const [instapay, setInstapay] = React.useState<InstapayDraft>(initial);
  const [saving, setSaving] = React.useState(false);
  const [saved, setSaved] = React.useState(false);
  React.useEffect(() => setInstapay(initial), [initial]);

  async function save() {
    if (!user) return;
    const link = instapay.link.trim();
    if (link && !/^https?:\/\/(?:www\.)?ipn\.eg\/S\/\S+/i.test(link)) {
      toast.error(ar ? "رابط InstaPay غير صالح. الصيغة: https://ipn.eg/S/username" : "Invalid InstaPay link. Format: https://ipn.eg/S/username");
      return;
    }
    setSaving(true);
    try {
      if (isFirebaseConfigured && db) await updateDoc(doc(db, "therapists", user.uid), { instapay: { ...instapay, link } });
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (err) {
      console.error("instapay save", err);
      toast.error(ar ? "تعذّر الحفظ." : "Couldn't save.");
    } finally {
      setSaving(false);
    }
  }

  const field = (key: keyof InstapayDraft, label: string, ph: string) => (
    <label className="block">
      <span className="text-xs font-medium uppercase tracking-wider text-ink-muted">{label}</span>
      <input value={instapay[key]} onChange={(e) => setInstapay((p) => ({ ...p, [key]: e.target.value }))} placeholder={ph}
        className="mt-1.5 w-full rounded-xl border border-border bg-background px-3 py-2.5 text-sm" />
    </label>
  );

  return (
    <div className="rounded-3xl border border-border/70 bg-card p-6 shadow-soft">
      <div className="flex items-center gap-3">
        <span className="grid h-9 w-9 place-items-center rounded-xl bg-sky/40"><QrCode className="h-4 w-4" /></span>
        <div>
          <h2 className="font-display text-2xl">InstaPay</h2>
          <p className="text-xs text-ink-muted">{ar ? "يرى المرضى رابطك كزر على الجوال وكود QR على الكمبيوتر. بطاقات الدفع التجريبية لا تحتاج إعدادًا." : "Patients see your link as a button on mobile and a QR code on desktop. Test card payments need no setup."}</p>
        </div>
      </div>
      <div className="mt-5 grid gap-4 md:grid-cols-3">
        {field("link", ar ? "رابط InstaPay" : "InstaPay link", "https://ipn.eg/S/your.handle")}
        {field("handle", ar ? "المعرّف" : "Handle", "your.handle")}
        {field("recipientName", ar ? "اسم المستلم" : "Recipient name", "Dr. Layla Hassan")}
      </div>
      <div className="mt-4 flex justify-end">
        <button type="button" onClick={() => void save()} disabled={saving}
          className="inline-flex items-center gap-2 rounded-full bg-ink px-5 py-2.5 text-sm font-semibold text-cream disabled:opacity-50">
          {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : saved ? <Check className="h-4 w-4" /> : null}
          {saved ? (ar ? "محفوظ" : "Saved") : (ar ? "حفظ" : "Save")}
        </button>
      </div>
    </div>
  );
}
