import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { SiteShell } from "@/components/site/SiteShell";
import { RouteGuard } from "@/components/site/RouteGuard";
import { useI18n } from "@/i18n/I18nProvider";
import { useAuth } from "@/lib/auth";
import { db, isFirebaseConfigured } from "@/lib/firebase";
import { doc, getDoc, onSnapshot } from "firebase/firestore";
import { DEMO_THERAPISTS } from "@/lib/demo/therapists";
import type { TherapistInstapay } from "@/lib/types";
import { QRCodeSVG } from "qrcode.react";
import * as React from "react";
import {
  Banknote, ShieldCheck, Loader2, Check, Copy, ExternalLink, CreditCard, FlaskConical,
  Lock, AlertCircle, Clock, ChevronDown, Upload, FileCheck2, X,
} from "lucide-react";
import { formatPrice } from "@/lib/money";
import { toast } from "sonner";
import {
  TEST_CARDS, TEST_OTP, digitsOnly, expiryValid, findTestCard, formatCardNumber, luhnValid,
} from "@/lib/payments/test-cards";
import { uploadFile, uploadErrorMessage, UploadError } from "@/lib/uploads/client";
import { toIso } from "@/lib/availability/schedule";

export const Route = createFileRoute("/checkout/$bookingId")({
  head: () => ({ meta: [{ title: "Checkout — Thera" }] }),
  component: () => (
    <RouteGuard requireAuth>
      <CheckoutPage />
    </RouteGuard>
  ),
});

type Currency = "EGP" | "USD" | "SAR" | "AED";
type BookingStatus = "pending_payment" | "awaiting_verification" | "confirmed" | "completed" | "cancelled" | "refunded";

type BookingSummary = {
  therapistId: string;
  therapistName: string;
  therapistTitle?: string;
  amount: number;
  currency: Currency;
  startsAt?: string | null;
  childName?: string | null;
  instapay?: TherapistInstapay;
  lockExpiresAt?: string | null;
  isInstant?: boolean;
};

type Capabilities = { sandboxCards: boolean; polar: boolean; polarMode: "sandbox" | "production" };

const LOCK_MS = 15 * 60 * 1000;

function CheckoutPage() {
  const { t, locale } = useI18n();
  const ar = locale === "ar";
  const { bookingId } = Route.useParams();
  const navigate = useNavigate();
  const [summary, setSummary] = React.useState<BookingSummary | null>(null);
  const [status, setStatus] = React.useState<BookingStatus | null>(null);
  const [notFound, setNotFound] = React.useState(false);
  const [remaining, setRemaining] = React.useState<number | null>(null);
  const [method, setMethod] = React.useState<"card" | "instapay">("card");
  const [caps, setCaps] = React.useState<Capabilities>({ sandboxCards: true, polar: false, polarMode: "sandbox" });

  React.useEffect(() => {
    fetch("/api/polar/checkout")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d && setCaps({ sandboxCards: d.sandboxCards !== false, polar: !!d.polar, polarMode: d.polarMode ?? "sandbox" }))
      .catch(() => {});
  }, []);

  // Live booking doc: reacts instantly when a therapist approves an InstaPay proof.
  React.useEffect(() => {
    if (!isFirebaseConfigured || !db || !bookingId) {
      const therapistId = bookingId.startsWith("demo-") ? bookingId.split("-")[1] : null;
      const th = DEMO_THERAPISTS.find((x) => x.id === therapistId) ?? DEMO_THERAPISTS[0];
      setSummary({ therapistId: th.id, therapistName: th.displayName, therapistTitle: th.title, amount: th.pricePerSession, currency: th.currency, instapay: th.instapay });
      setStatus("pending_payment");
      return;
    }
    const firestore = db;
    let therapistLoaded = false;
    const unsub = onSnapshot(
      doc(firestore, "bookings", bookingId),
      async (snap) => {
        if (!snap.exists()) { setNotFound(true); return; }
        const b = snap.data() as {
          therapistId: string; amount: number; currency: Currency; startsAt?: unknown; childName?: string | null;
          slotId?: string | null; status: BookingStatus; isInstant?: boolean; createdAt?: unknown;
        };
        setStatus(b.status);
        if (therapistLoaded) return;
        therapistLoaded = true;
        let lockExpiresAt: string | null = null;
        if (b.slotId) {
          try {
            const slot = await getDoc(doc(firestore, "availabilitySlots", b.slotId));
            const lockedIso = toIso(slot.data()?.lockedAt);
            if (lockedIso) lockExpiresAt = new Date(new Date(lockedIso).getTime() + LOCK_MS).toISOString();
          } catch { /* ignore */ }
        } else if (b.isInstant) {
          const createdIso = toIso(b.createdAt);
          if (createdIso) lockExpiresAt = new Date(new Date(createdIso).getTime() + LOCK_MS).toISOString();
        }
        let therapistName = ar ? "المعالج" : "Therapist";
        let therapistTitle: string | undefined;
        let instapay: TherapistInstapay | undefined;
        try {
          const ts = await getDoc(doc(firestore, "therapists", b.therapistId));
          if (ts.exists()) {
            const td = ts.data() as { displayName: string; title?: string; instapay?: TherapistInstapay };
            therapistName = td.displayName;
            therapistTitle = td.title;
            instapay = td.instapay;
          }
        } catch { /* ignore */ }
        setSummary({
          therapistId: b.therapistId, therapistName, therapistTitle, amount: b.amount, currency: b.currency,
          startsAt: toIso(b.startsAt), childName: b.childName ?? null, instapay, lockExpiresAt, isInstant: b.isInstant,
        });
      },
      () => setNotFound(true),
    );
    return unsub;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bookingId]);

  React.useEffect(() => {
    if (status === "confirmed") navigate({ to: "/checkout/success", search: { bookingId } });
  }, [status, bookingId, navigate]);

  React.useEffect(() => {
    if (!summary?.lockExpiresAt || status !== "pending_payment") { setRemaining(null); return; }
    const tick = () => setRemaining(Math.max(0, Math.floor((new Date(summary.lockExpiresAt!).getTime() - Date.now()) / 1000)));
    tick();
    const id = window.setInterval(tick, 1000);
    return () => window.clearInterval(id);
  }, [summary?.lockExpiresAt, status]);

  const expired = remaining === 0 || status === "cancelled" || status === "refunded";
  const slotLabel = summary?.startsAt
    ? new Date(summary.startsAt).toLocaleString(ar ? "ar-EG" : "en-US", { weekday: "long", day: "numeric", month: "long", hour: "numeric", minute: "2-digit" })
    : summary?.isInstant ? (ar ? "جلسة فورية — الآن" : "Instant session — now") : "—";

  if (notFound) {
    return (
      <SiteShell>
        <section className="mx-auto max-w-lg px-5 pb-20 pt-hero-under-site-header text-center">
          <AlertCircle className="mx-auto h-12 w-12 text-ink-muted" />
          <h1 className="mt-4 font-display text-3xl">{ar ? "لم نجد هذا الحجز" : "We couldn't find this booking"}</h1>
          <Link to="/therapists" className="mt-6 inline-block rounded-full bg-ink px-6 py-3 text-sm font-semibold text-cream">{ar ? "تصفّح المعالجين" : "Browse therapists"}</Link>
        </section>
      </SiteShell>
    );
  }

  return (
    <SiteShell>
      <section className="mx-auto grid max-w-6xl gap-8 px-5 pb-16 pt-hero-under-site-header md:grid-cols-5 md:px-8">
        <div className="md:col-span-3">
          <p className="text-xs font-semibold uppercase tracking-[0.25em] text-ink-muted">{t.booking.review}</p>
          <h1 className="hero-title mt-2 font-display text-4xl md:text-5xl">{t.booking.pay}</h1>

          {caps.polarMode !== "production" && (
            <div className="mt-4 flex items-start gap-3 rounded-2xl border border-amber-300/60 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
              <FlaskConical className="mt-0.5 h-4 w-4 shrink-0" />
              <p>
                <span className="font-semibold">{ar ? "وضع الاختبار" : "Test mode"}</span>
                {" — "}
                {ar ? "لن يتم خصم أي أموال حقيقية. استخدم بطاقات الاختبار الموضحة أدناه." : "no real money is charged. Use the test cards shown below."}
              </p>
            </div>
          )}

          {remaining != null && !expired && (
            <p className={`mt-4 inline-flex items-center gap-2 rounded-full px-3 py-1 text-sm ${remaining <= 120 ? "bg-destructive/10 font-semibold text-destructive" : "bg-muted text-ink-muted"}`}>
              <Clock className="h-4 w-4" />
              {ar ? "الموعد محجوز لك لمدة " : "Slot held for "}
              <span className="tabular-nums">{Math.floor(remaining / 60)}:{String(remaining % 60).padStart(2, "0")}</span>
            </p>
          )}

          {status === "awaiting_verification" ? (
            <AwaitingVerification ar={ar} therapistName={summary?.therapistName} />
          ) : expired ? (
            <div className="mt-6 rounded-3xl border border-border/70 bg-card p-6 text-center shadow-soft">
              <Clock className="mx-auto h-10 w-10 text-ink-muted" />
              <p className="mt-3 font-semibold">{ar ? "انتهت مهلة حجز الموعد" : "This slot hold has expired"}</p>
              <p className="mt-1 text-sm text-ink-muted">{ar ? "لم يتم خصم أي مبلغ. اختر موعدًا جديدًا للمتابعة." : "You weren't charged. Pick a new time to continue."}</p>
              {summary?.therapistId && (
                <Link to="/therapists/$id" params={{ id: summary.therapistId }} className="mt-5 inline-block rounded-full bg-ink px-6 py-3 text-sm font-semibold text-cream">
                  {ar ? "اختر موعدًا جديدًا" : "Choose a new time"}
                </Link>
              )}
            </div>
          ) : (
            <>
              <div role="tablist" className="mt-6 grid grid-cols-2 gap-2 rounded-2xl bg-muted/40 p-1">
                <MethodTab active={method === "card"} onClick={() => setMethod("card")} Icon={CreditCard} label={ar ? "بطاقة بنكية" : "Card"} />
                <MethodTab active={method === "instapay"} onClick={() => setMethod("instapay")} Icon={Banknote} label="InstaPay" />
              </div>
              <div className="mt-4 rounded-3xl border border-border/70 bg-card p-6 shadow-soft">
                {method === "card" ? (
                  <CardPanel bookingId={bookingId} caps={caps} amountLabel={summary ? formatPrice(summary.amount, summary.currency, locale) : ""} />
                ) : (
                  <InstaPayPanel bookingId={bookingId} instapay={summary?.instapay} amountLabel={summary ? formatPrice(summary.amount, summary.currency, locale) : ""} />
                )}
              </div>
            </>
          )}

          <div className="mt-4 flex items-center gap-2 text-xs text-ink-muted">
            <ShieldCheck className="h-4 w-4" />
            {ar ? "لا نخزّن بيانات بطاقتك. الاتصال مشفّر." : "We never store your card details. Connection is encrypted."}
          </div>
        </div>

        <aside className="md:col-span-2">
          <div className="sticky top-24 rounded-3xl border border-border/70 bg-cream p-6 shadow-soft">
            <p className="text-xs font-semibold uppercase tracking-wider text-ink-muted">{ar ? "ملخص الطلب" : "Order summary"}</p>
            <p className="mt-1 text-xs text-ink-muted">{t.booking.bookingRef}{bookingId.slice(0, 8).toUpperCase()}</p>
            <div className="mt-4 space-y-3 text-sm">
              <Row label={ar ? "المعالج" : "Therapist"} value={summary?.therapistName ?? "—"} />
              {summary?.therapistTitle && <Row label={ar ? "التخصص" : "Specialty"} value={summary.therapistTitle} />}
              <Row label={ar ? "الموعد" : "Session"} value={slotLabel} />
              {summary?.childName ? <Row label={ar ? "الطفل" : "Child"} value={summary.childName} /> : null}
            </div>
            <div className="mt-5 space-y-2 border-t border-border/60 pt-4 text-sm">
              <Row label={ar ? "رسوم الجلسة" : "Session fee"} value={summary ? formatPrice(summary.amount, summary.currency, locale) : "—"} />
              <Row label={ar ? "رسوم الخدمة" : "Service fee"} value={ar ? "مجانًا" : "Free"} />
              <Row label={ar ? "الإجمالي" : "Total"} value={summary ? formatPrice(summary.amount, summary.currency, locale) : "—"} bold />
            </div>
            <ul className="mt-4 space-y-1.5 text-[12px] text-ink-muted">
              <li className="flex gap-2"><Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" />{ar ? "إلغاء مجاني واسترداد كامل قبل 24 ساعة." : "Free cancellation & full refund up to 24h before."}</li>
              <li className="flex gap-2"><Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" />{ar ? "استرداد كامل إذا ألغى المعالج." : "Full refund if your therapist cancels."}</li>
              <li className="flex gap-2"><Check className="h-3.5 w-3.5 shrink-0 text-emerald-600" />{ar ? "غرفة فيديو خاصة ومشفّرة." : "Private, encrypted video room."}</li>
            </ul>
          </div>
        </aside>
      </section>
    </SiteShell>
  );
}

function MethodTab({ active, onClick, Icon, label }: { active: boolean; onClick: () => void; Icon: typeof CreditCard; label: string }) {
  return (
    <button
      type="button" role="tab" aria-selected={active} onClick={onClick}
      className={`flex items-center justify-center gap-2 rounded-xl py-2.5 text-sm font-semibold transition-all ${active ? "bg-card text-ink shadow-sm" : "text-ink-muted hover:bg-card/40 hover:text-ink"}`}
    >
      <Icon className="h-4 w-4" />{label}
    </button>
  );
}

function AwaitingVerification({ ar, therapistName }: { ar: boolean; therapistName?: string }) {
  const { effectiveRole } = useAuth();
  return (
    <div className="mt-6 rounded-3xl border border-sky/60 bg-sky/15 p-6 shadow-soft">
      <div className="flex items-start gap-3">
        <Loader2 className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-ink-muted" />
        <div>
          <p className="font-semibold">{ar ? "إثبات الدفع قيد المراجعة" : "Your payment proof is being reviewed"}</p>
          <p className="mt-1 text-sm text-ink-muted">
            {ar
              ? `سيراجع ${therapistName ?? "المعالج"} التحويل ويؤكد الحجز. الموعد محجوز لك حتى ذلك الحين، وستنتقل هذه الصفحة تلقائيًا عند التأكيد.`
              : `${therapistName ?? "Your therapist"} will check the transfer and confirm. Your slot stays held until then — this page updates automatically once confirmed.`}
          </p>
          <Link to="/dashboard/$role/bookings" params={{ role: effectiveRole ?? "adult" }} className="mt-4 inline-block text-sm font-semibold underline">
            {ar ? "عرض حجوزاتي" : "View my bookings"}
          </Link>
        </div>
      </div>
    </div>
  );
}

// ─── Card (test-mode gateway + optional Polar sandbox) ──────────────────────

const ERROR_COPY: Record<string, { en: string; ar: string }> = {
  card_declined: { en: "Your card was declined. Try another card.", ar: "تم رفض البطاقة. جرّب بطاقة أخرى." },
  insufficient_funds: { en: "Insufficient funds on this card.", ar: "الرصيد غير كافٍ في هذه البطاقة." },
  expired_card: { en: "This card has expired.", ar: "هذه البطاقة منتهية الصلاحية." },
  otp_incorrect: { en: "That code is incorrect. Try again.", ar: "الرمز غير صحيح. حاول مرة أخرى." },
  "slot-lock-expired": { en: "Your slot hold expired. Please pick the time again.", ar: "انتهت مهلة حجز الموعد. اختر الموعد مرة أخرى." },
  "instant-expired": { en: "This instant session request expired.", ar: "انتهت صلاحية طلب الجلسة الفورية." },
  "booking-not-payable": { en: "This booking can no longer be paid.", ar: "لم يعد بالإمكان دفع هذا الحجز." },
  rate_limited: { en: "Too many attempts — wait a minute.", ar: "محاولات كثيرة، انتظر دقيقة." },
  polar_not_configured: { en: "Polar checkout isn't set up yet.", ar: "الدفع عبر Polar غير مُعدّ بعد." },
};

function errorText(code: string | undefined, ar: boolean) {
  const e = code ? ERROR_COPY[code] : undefined;
  if (e) return ar ? e.ar : e.en;
  return ar ? "تعذّر إتمام الدفع. حاول مرة أخرى." : "Payment couldn't be completed. Please try again.";
}

function CardPanel({ bookingId, caps, amountLabel }: { bookingId: string; caps: Capabilities; amountLabel: string }) {
  const { locale } = useI18n();
  const ar = locale === "ar";
  const { user } = useAuth();
  const navigate = useNavigate();
  const [name, setName] = React.useState("");
  const [number, setNumber] = React.useState("");
  const [expiry, setExpiry] = React.useState("");
  const [cvc, setCvc] = React.useState("");
  const [touched, setTouched] = React.useState(false);
  const [busy, setBusy] = React.useState(false);
  const [polarBusy, setPolarBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [otpStep, setOtpStep] = React.useState(false);
  const [otp, setOtp] = React.useState("");
  const [showCards, setShowCards] = React.useState(true);

  const card = findTestCard(number);
  const digits = digitsOnly(number);
  const errors = {
    name: name.trim().length < 2 ? (ar ? "اكتب الاسم كما على البطاقة" : "Enter the name on the card") : null,
    number: digits.length < 16 || !luhnValid(digits)
      ? (ar ? "رقم البطاقة غير مكتمل" : "Card number is incomplete")
      : !card ? (ar ? "وضع الاختبار: استخدم إحدى بطاقات الاختبار أدناه فقط — لا تُدخل بطاقة حقيقية." : "Test mode: only the test cards below work — never enter a real card.") : null,
    expiry: !expiryValid(expiry) ? (ar ? "تاريخ غير صالح (MM/YY)" : "Invalid date (MM/YY)") : null,
    cvc: !/^\d{3,4}$/.test(cvc) ? (ar ? "3 أرقام" : "3 digits") : null,
  };
  const valid = !errors.name && !errors.number && !errors.expiry && !errors.cvc;

  function applyCard(n: string) {
    setNumber(formatCardNumber(n));
    const d = new Date();
    setExpiry(`12/${String((d.getFullYear() + 3) % 100).padStart(2, "0")}`);
    setCvc("123");
    if (!name) setName(user?.displayName ?? (ar ? "مستخدم تجريبي" : "Test User"));
    setError(null);
    setOtpStep(false);
  }

  function formatExpiry(v: string) {
    const d = digitsOnly(v).slice(0, 4);
    return d.length > 2 ? `${d.slice(0, 2)}/${d.slice(2)}` : d;
  }

  async function pay(e?: React.FormEvent) {
    e?.preventDefault();
    setTouched(true);
    if (!valid || !card || !user) return;
    setBusy(true);
    setError(null);
    try {
      const token = await user.getIdToken();
      const res = await fetch("/api/payments/sandbox", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ bookingId, scenario: card.scenario, brand: card.brand, last4: digits.slice(-4), otp: otpStep ? otp : undefined }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; requiresAction?: string; receiptNumber?: string };
      if (data.requiresAction === "otp") {
        setOtpStep(true);
        if (data.error === "otp_incorrect") setError(errorText("otp_incorrect", ar));
        return;
      }
      if (!res.ok || !data.ok) { setError(errorText(data.error, ar)); return; }
      toast.success(ar ? "تم الدفع بنجاح" : "Payment successful");
      navigate({ to: "/checkout/success", search: { bookingId, receipt: data.receiptNumber } });
    } catch {
      setError(errorText(undefined, ar));
    } finally {
      setBusy(false);
    }
  }

  async function payWithPolar() {
    if (!user) return;
    setPolarBusy(true);
    setError(null);
    try {
      const token = await user.getIdToken();
      const res = await fetch("/api/polar/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ bookingId }),
      });
      const data = (await res.json().catch(() => ({}))) as { checkoutUrl?: string; error?: string };
      if (!res.ok || !data.checkoutUrl) { setError(errorText(data.error, ar)); return; }
      window.location.assign(data.checkoutUrl);
    } catch {
      setError(errorText(undefined, ar));
    } finally {
      setPolarBusy(false);
    }
  }

  if (otpStep) {
    return (
      <form onSubmit={pay} className="space-y-4 text-sm">
        <div className="flex items-center gap-3">
          <span className="grid h-10 w-10 place-items-center rounded-2xl bg-lavender/50"><Lock className="h-5 w-5" /></span>
          <div>
            <p className="font-semibold">{ar ? "تحقق من البنك (3-D Secure)" : "Bank verification (3-D Secure)"}</p>
            <p className="text-xs text-ink-muted">{ar ? `أدخل الرمز المرسل لهاتفك. في وضع الاختبار استخدم ${TEST_OTP}.` : `Enter the code sent to your phone. In test mode use ${TEST_OTP}.`}</p>
          </div>
        </div>
        <input
          autoFocus inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={otp}
          onChange={(e) => setOtp(digitsOnly(e.target.value).slice(0, 6))}
          className="w-full rounded-2xl border border-border bg-background px-4 py-3 text-center font-mono text-2xl tracking-[0.5em]"
          placeholder="••••••" aria-label={ar ? "رمز التحقق" : "Verification code"}
        />
        {error && <ErrorNote text={error} />}
        <div className="flex gap-2">
          <button type="button" onClick={() => { setOtpStep(false); setOtp(""); setError(null); }} className="rounded-full border border-border px-5 py-3 font-semibold">{ar ? "رجوع" : "Back"}</button>
          <button disabled={busy || otp.length !== 6} className="flex flex-1 items-center justify-center gap-2 rounded-full bg-ink px-5 py-3 font-semibold text-cream disabled:opacity-50">
            {busy && <Loader2 className="h-4 w-4 animate-spin" />}{ar ? "تأكيد" : "Verify & pay"}
          </button>
        </div>
      </form>
    );
  }

  const fieldCls = (bad: boolean) =>
    `mt-1 w-full rounded-xl border bg-background px-3 py-2.5 text-sm outline-none transition focus:ring-2 focus:ring-ink/20 ${bad ? "border-destructive" : "border-border"}`;

  return (
    <div className="space-y-5 text-sm">
      {caps.sandboxCards && (
        <>
          <div className="rounded-2xl border border-dashed border-border bg-muted/30">
            <button type="button" onClick={() => setShowCards((s) => !s)} className="flex w-full items-center justify-between px-4 py-3 text-start">
              <span className="font-semibold">{ar ? "بطاقات الاختبار" : "Test cards"}</span>
              <ChevronDown className={`h-4 w-4 transition-transform ${showCards ? "rotate-180" : ""}`} />
            </button>
            {showCards && (
              <ul className="divide-y divide-border/60 border-t border-border/60">
                {TEST_CARDS.map((c) => (
                  <li key={c.number} className="flex items-center justify-between gap-3 px-4 py-2">
                    <div className="min-w-0">
                      <p className="font-mono text-xs">{formatCardNumber(c.number)}</p>
                      <p className="truncate text-xs text-ink-muted">{ar ? c.labelAr : c.labelEn}</p>
                    </div>
                    <button type="button" onClick={() => applyCard(c.number)} className="shrink-0 rounded-full border border-border bg-card px-3 py-1 text-xs font-semibold hover:bg-muted">
                      {ar ? "استخدم" : "Use"}
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <form onSubmit={pay} noValidate className="space-y-3">
            <label className="block">
              <span className="text-xs font-medium text-ink-muted">{ar ? "الاسم على البطاقة" : "Name on card"}</span>
              <input value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" className={fieldCls(touched && !!errors.name)} />
              {touched && errors.name && <FieldError text={errors.name} />}
            </label>
            <label className="block">
              <span className="text-xs font-medium text-ink-muted">{ar ? "رقم البطاقة" : "Card number"}</span>
              <div className="relative">
                <input
                  value={number} onChange={(e) => setNumber(formatCardNumber(e.target.value))} inputMode="numeric" autoComplete="off" dir="ltr"
                  placeholder="4242 4242 4242 4242" className={`${fieldCls(touched && !!errors.number)} pe-24 font-mono`}
                />
                {card && <span className="absolute end-3 top-1/2 -translate-y-1/2 rounded-md bg-muted px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider">{card.brand}</span>}
              </div>
              {touched && errors.number && <FieldError text={errors.number} />}
            </label>
            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="text-xs font-medium text-ink-muted">{ar ? "تاريخ الانتهاء" : "Expiry"}</span>
                <input value={expiry} onChange={(e) => setExpiry(formatExpiry(e.target.value))} inputMode="numeric" autoComplete="off" dir="ltr" placeholder="MM/YY" className={fieldCls(touched && !!errors.expiry)} />
                {touched && errors.expiry && <FieldError text={errors.expiry} />}
              </label>
              <label className="block">
                <span className="text-xs font-medium text-ink-muted">CVC</span>
                <input value={cvc} onChange={(e) => setCvc(digitsOnly(e.target.value).slice(0, 4))} inputMode="numeric" autoComplete="off" dir="ltr" placeholder="123" className={fieldCls(touched && !!errors.cvc)} />
                {touched && errors.cvc && <FieldError text={errors.cvc} />}
              </label>
            </div>
            {error && <ErrorNote text={error} />}
            <button disabled={busy} className="flex w-full items-center justify-center gap-2 rounded-full bg-ink px-5 py-3.5 text-base font-semibold text-cream shadow-soft transition active:scale-[0.98] disabled:opacity-60">
              {busy ? <Loader2 className="h-5 w-5 animate-spin" /> : <Lock className="h-4 w-4" />}
              {busy ? (ar ? "جارٍ المعالجة…" : "Processing…") : `${ar ? "ادفع" : "Pay"} ${amountLabel}`}
            </button>
          </form>
        </>
      )}

      {caps.polar && (
        <div className="space-y-2">
          {caps.sandboxCards && (
            <div className="flex items-center gap-3 text-xs text-ink-muted"><span className="h-px flex-1 bg-border" />{ar ? "أو" : "or"}<span className="h-px flex-1 bg-border" /></div>
          )}
          <button type="button" onClick={payWithPolar} disabled={polarBusy} className="flex w-full items-center justify-center gap-2 rounded-full border border-border bg-card px-5 py-3 font-semibold hover:bg-muted disabled:opacity-60">
            {polarBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : <ExternalLink className="h-4 w-4" />}
            {ar ? "ادفع عبر صفحة Polar الآمنة" : "Pay on Polar's secure checkout"}
            {caps.polarMode === "sandbox" && <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold uppercase text-amber-900">sandbox</span>}
          </button>
          {caps.polarMode === "sandbox" && (
            <p className="text-center text-[11px] text-ink-muted">{ar ? "على صفحة Polar استخدم البطاقة 4242 4242 4242 4242 وأي تاريخ مستقبلي." : "On Polar's page use card 4242 4242 4242 4242 with any future date."}</p>
          )}
          {!caps.sandboxCards && error && <ErrorNote text={error} />}
        </div>
      )}

      {!caps.sandboxCards && !caps.polar && (
        <p className="py-6 text-center text-ink-muted">{ar ? "الدفع بالبطاقة غير متاح حاليًا. استخدم InstaPay." : "Card payments aren't available right now. Please use InstaPay."}</p>
      )}
    </div>
  );
}

function FieldError({ text }: { text: string }) {
  return <span className="mt-1 block text-xs text-destructive">{text}</span>;
}

function ErrorNote({ text }: { text: string }) {
  return (
    <div role="alert" className="flex items-start gap-2 rounded-xl bg-destructive/10 px-3 py-2 text-sm text-destructive">
      <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />{text}
    </div>
  );
}

// ─── InstaPay ───────────────────────────────────────────────────────────────

function useIsMobile(): boolean {
  const [mobile, setMobile] = React.useState(false);
  React.useEffect(() => {
    const mq = window.matchMedia("(pointer: coarse), (max-width: 768px)");
    setMobile(mq.matches);
    const handler = (e: MediaQueryListEvent) => setMobile(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);
  return mobile;
}

function InstaPayPanel({ bookingId, instapay, amountLabel }: { bookingId: string; instapay?: TherapistInstapay; amountLabel: string }) {
  const { locale } = useI18n();
  const ar = locale === "ar";
  const { user } = useAuth();
  const isMobile = useIsMobile();
  const [file, setFile] = React.useState<File | null>(null);
  const [preview, setPreview] = React.useState<string | null>(null);
  const [reference, setReference] = React.useState("");
  const [submitting, setSubmitting] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [copied, setCopied] = React.useState(false);

  const payLink = instapay?.link ?? "";
  const handle = instapay?.handle ?? "";
  const recipientName = instapay?.recipientName ?? "";

  React.useEffect(() => {
    if (!file || !file.type.startsWith("image/")) { setPreview(null); return; }
    const url = URL.createObjectURL(file);
    setPreview(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);

  async function copyHandle() {
    try { await navigator.clipboard.writeText(handle); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* ignore */ }
  }

  async function submitProof() {
    if (!user) return;
    if (!file && reference.trim().length < 4) {
      setError(ar ? "ارفع لقطة التحويل أو اكتب رقم العملية." : "Upload the transfer screenshot or enter the transaction reference.");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      let uploaded: { id: string; url: string } | null = null;
      if (file) uploaded = await uploadFile(file, "payment_proof");
      const token = await user.getIdToken();
      const res = await fetch("/api/instapay/proof", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ bookingId, fileUrl: uploaded?.url, uploadId: uploaded?.id, reference }),
      });
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) { setError(errorText(data.error, ar)); return; }
      toast.success(ar ? "تم إرسال الإثبات للمراجعة" : "Proof sent for review");
      // The page switches to the "awaiting verification" state via the live booking listener.
    } catch (err) {
      setError(err instanceof UploadError ? uploadErrorMessage(err.code, locale) : errorText(undefined, ar));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="space-y-5 text-sm">
      <ol className="space-y-1.5 text-ink-muted">
        <li><span className="font-semibold text-ink">1.</span> {ar ? `حوّل ${amountLabel} عبر InstaPay إلى المعالج.` : `Send ${amountLabel} to your therapist via InstaPay.`}</li>
        <li><span className="font-semibold text-ink">2.</span> {ar ? "ارفع لقطة الشاشة أو رقم العملية." : "Upload the screenshot or transaction reference."}</li>
        <li><span className="font-semibold text-ink">3.</span> {ar ? "يؤكد المعالج الاستلام ويُحجز موعدك." : "Your therapist confirms and your session is booked."}</li>
      </ol>

      {payLink ? (
        isMobile ? (
          <a href={payLink} target="_blank" rel="noreferrer" className="flex w-full items-center justify-center gap-2 rounded-2xl bg-sky/80 px-5 py-4 text-base font-semibold text-ink shadow-soft hover:bg-sky">
            <ExternalLink className="h-5 w-5" />{ar ? "افتح InstaPay" : "Open InstaPay"}
          </a>
        ) : (
          <div className="flex flex-col items-center gap-3 rounded-2xl bg-sky/20 p-6">
            <QRCodeSVG value={payLink} size={180} level="H" className="rounded-xl bg-white p-2" />
            <p className="text-xs text-ink-muted">{ar ? "امسح بهاتفك لفتح InstaPay" : "Scan with your phone to open InstaPay"}</p>
          </div>
        )
      ) : !handle ? (
        <div className="rounded-2xl bg-muted/60 p-4 text-xs text-ink-muted">
          {ar ? "لم يُضِف هذا المعالج بيانات InstaPay بعد — استخدم الدفع بالبطاقة." : "This therapist hasn't added InstaPay details yet — please pay by card."}
        </div>
      ) : null}

      {(handle || recipientName) && (
        <div className="grid gap-3 sm:grid-cols-2">
          {recipientName && (
            <div className="rounded-2xl bg-lavender/30 p-4">
              <p className="text-xs uppercase tracking-wider text-ink-muted">{ar ? "المستلم" : "Recipient"}</p>
              <p className="mt-1 font-semibold">{recipientName}</p>
            </div>
          )}
          {handle && (
            <div className="rounded-2xl bg-blush/30 p-4">
              <p className="text-xs uppercase tracking-wider text-ink-muted">{ar ? "عنوان InstaPay" : "InstaPay address"}</p>
              <div className="mt-1 flex items-center justify-between gap-2">
                <span className="truncate font-mono font-semibold" dir="ltr">{handle}</span>
                <button type="button" onClick={copyHandle} className="flex shrink-0 items-center gap-1 rounded-full border border-border bg-card px-2 py-1 text-xs">
                  <Copy className="h-3 w-3" /> {copied ? (ar ? "تم" : "Copied") : (ar ? "نسخ" : "Copy")}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      <div className="space-y-3 rounded-2xl border border-dashed border-border p-4">
        {file ? (
          <div className="flex items-center gap-3">
            {preview ? <img src={preview} alt="" className="h-14 w-14 rounded-lg object-cover" /> : <FileCheck2 className="h-8 w-8 text-ink-muted" />}
            <p className="min-w-0 flex-1 truncate text-sm">{file.name}</p>
            <button type="button" onClick={() => setFile(null)} aria-label={ar ? "إزالة" : "Remove"} className="rounded-full p-1.5 hover:bg-muted"><X className="h-4 w-4" /></button>
          </div>
        ) : (
          <label className="flex cursor-pointer flex-col items-center gap-2 rounded-xl py-4 text-ink-muted hover:bg-muted/40">
            <Upload className="h-6 w-6" />
            <span className="font-semibold text-ink">{ar ? "ارفع لقطة التحويل" : "Upload transfer screenshot"}</span>
            <span className="text-xs">PNG, JPG, PDF · {ar ? "حتى 5 ميجابايت" : "up to 5 MB"}</span>
            <input type="file" accept="image/png,image/jpeg,image/webp,application/pdf" className="sr-only" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </label>
        )}
        <label className="block">
          <span className="text-xs font-medium text-ink-muted">{ar ? "رقم العملية (اختياري)" : "Transaction reference (optional)"}</span>
          <input value={reference} onChange={(e) => setReference(e.target.value)} dir="ltr" className="mt-1 w-full rounded-xl border border-border bg-background px-3 py-2 text-sm" placeholder="e.g. 202612051234" />
        </label>
      </div>

      {error && <ErrorNote text={error} />}

      <button onClick={submitProof} disabled={submitting} className="flex w-full items-center justify-center gap-2 rounded-full bg-ink px-5 py-3.5 text-sm font-semibold text-cream shadow-soft transition active:scale-[0.98] disabled:opacity-50">
        {submitting && <Loader2 className="h-4 w-4 animate-spin" />}
        {ar ? "أرسل إثبات الدفع" : "Submit payment proof"}
      </button>
    </div>
  );
}

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <div className={`flex justify-between gap-4 ${bold ? "font-display text-lg" : "text-ink-muted"}`}>
      <span>{label}</span><span className="text-end text-foreground">{value}</span>
    </div>
  );
}
