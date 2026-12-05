import { createFileRoute, Link } from "@tanstack/react-router";
import { SiteShell } from "@/components/site/SiteShell";
import { useI18n } from "@/i18n/I18nProvider";
import { useAuth } from "@/lib/auth";
import { db, isFirebaseConfigured } from "@/lib/firebase";
import { doc, getDoc, onSnapshot } from "firebase/firestore";
import { CheckCircle2, Calendar, Video, Loader2, AlertCircle, Download, Receipt, MessageCircle } from "lucide-react";
import * as React from "react";
import { z } from "zod";
import { formatPrice } from "@/lib/money";
import { toIso } from "@/lib/availability/schedule";

const searchSchema = z.object({
  bookingId: z.string().optional(),
  receipt: z.string().optional(),
  checkout_id: z.string().optional(),
});

export const Route = createFileRoute("/checkout/success")({
  head: () => ({ meta: [{ title: "Booking confirmed — Thera" }] }),
  validateSearch: searchSchema,
  component: SuccessPage,
});

type BookingView = {
  status: string;
  therapistId: string;
  therapistName?: string;
  amount: number;
  currency: string;
  startsAt: string | null;
  endsAt: string | null;
  paymentId?: string | null;
  paymentProvider?: string | null;
};

type PaymentView = { receiptNumber?: string; brand?: string | null; last4?: string | null; provider?: string; sandbox?: boolean };

function icsFor(b: BookingView, bookingId: string) {
  const fmt = (iso: string) => iso.replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const start = b.startsAt!;
  const end = b.endsAt ?? new Date(new Date(start).getTime() + 50 * 60_000).toISOString();
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//Thera//Booking//EN", "BEGIN:VEVENT",
    `UID:${bookingId}@thera`, `DTSTAMP:${fmt(new Date().toISOString())}`,
    `DTSTART:${fmt(start)}`, `DTEND:${fmt(end)}`,
    `SUMMARY:Therapy session${b.therapistName ? ` with ${b.therapistName}` : ""}`,
    `DESCRIPTION:Join from your Thera dashboard: ${origin}/dashboard`,
    "BEGIN:VALARM", "TRIGGER:-PT30M", "ACTION:DISPLAY", "DESCRIPTION:Therapy session in 30 minutes", "END:VALARM",
    "END:VEVENT", "END:VCALENDAR",
  ].join("\r\n");
}

function SuccessPage() {
  const { t, locale } = useI18n();
  const ar = locale === "ar";
  const { bookingId, receipt, checkout_id } = Route.useSearch();
  const { user, effectiveRole } = useAuth();
  const role = effectiveRole ?? "adult";
  const [booking, setBooking] = React.useState<BookingView | null>(null);
  const [payment, setPayment] = React.useState<PaymentView | null>(null);
  const [verifyState, setVerifyState] = React.useState<"idle" | "checking" | "failed">("idle");

  React.useEffect(() => {
    if (!bookingId || !isFirebaseConfigured || !db || !user) return;
    const firestore = db;
    let named = false;
    return onSnapshot(doc(firestore, "bookings", bookingId), async (snap) => {
      if (!snap.exists()) return;
      const d = snap.data();
      const view: BookingView = {
        status: d.status, therapistId: d.therapistId, amount: d.amount, currency: d.currency,
        startsAt: toIso(d.startsAt), endsAt: toIso(d.endsAt), paymentId: d.paymentId ?? null, paymentProvider: d.paymentProvider ?? null,
      };
      if (!named) {
        named = true;
        try {
          const ts = await getDoc(doc(firestore, "therapists", d.therapistId));
          view.therapistName = ts.data()?.displayName;
        } catch { /* ignore */ }
      }
      setBooking((prev) => ({ ...view, therapistName: view.therapistName ?? prev?.therapistName }));
      if (view.paymentId && view.status !== "pending_payment") {
        getDoc(doc(firestore, "payments", view.paymentId)).then((p) => p.exists() && setPayment(p.data() as PaymentView)).catch(() => {});
      }
    }, () => {});
  }, [bookingId, user]);

  // Returned from Polar's hosted checkout → ask the server to confirm with Polar.
  React.useEffect(() => {
    if (!checkout_id || !bookingId || !user) return;
    if (booking && booking.status !== "pending_payment") return;
    let cancelled = false;
    let attempts = 0;
    setVerifyState("checking");
    async function attempt() {
      attempts++;
      try {
        const token = await user!.getIdToken();
        const res = await fetch("/api/polar/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ bookingId, checkoutId: checkout_id }),
        });
        const data = (await res.json().catch(() => ({}))) as { status?: string };
        if (cancelled) return;
        if (data.status === "confirmed") { setVerifyState("idle"); return; }
        if (data.status === "failed" || attempts >= 8) { setVerifyState("failed"); return; }
      } catch {
        if (attempts >= 8) { setVerifyState("failed"); return; }
      }
      window.setTimeout(attempt, 2000);
    }
    void attempt();
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [checkout_id, bookingId, user]);

  const confirmed = !bookingId || !booking || booking.status === "confirmed" || booking.status === "completed";
  const pending = booking?.status === "pending_payment";

  function downloadIcs() {
    if (!booking?.startsAt || !bookingId) return;
    const blob = new Blob([icsFor(booking, bookingId)], { type: "text/calendar" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "thera-session.ics";
    a.click();
    URL.revokeObjectURL(a.href);
  }

  if (pending) {
    return (
      <SiteShell>
        <section className="mx-auto max-w-xl px-5 pb-20 pt-hero-under-site-header text-center">
          {verifyState === "failed" ? <AlertCircle className="mx-auto h-16 w-16 text-destructive" /> : <Loader2 className="mx-auto h-16 w-16 animate-spin text-ink-muted" />}
          <h1 className="mt-5 font-display text-4xl">
            {verifyState === "failed" ? (ar ? "لم يكتمل الدفع" : "Payment not completed") : (ar ? "جارٍ تأكيد الدفع…" : "Confirming your payment…")}
          </h1>
          <p className="mt-3 text-ink-muted">
            {verifyState === "failed"
              ? (ar ? "لم نتلقَّ تأكيد الدفع. لم يتم حجز الموعد — يمكنك المحاولة مرة أخرى." : "We didn't receive a payment confirmation. Your session isn't booked yet — you can try again.")
              : (ar ? "يستغرق هذا بضع ثوانٍ." : "This takes a few seconds.")}
          </p>
          {verifyState === "failed" && bookingId && (
            <Link to="/checkout/$bookingId" params={{ bookingId }} className="mt-6 inline-block rounded-full bg-ink px-6 py-3 text-sm font-semibold text-cream">{ar ? "العودة للدفع" : "Back to payment"}</Link>
          )}
        </section>
      </SiteShell>
    );
  }

  const when = booking?.startsAt
    ? new Date(booking.startsAt).toLocaleString(ar ? "ar-EG" : "en-US", { weekday: "long", day: "numeric", month: "long", hour: "numeric", minute: "2-digit" })
    : null;
  const receiptNo = payment?.receiptNumber ?? receipt;
  const method = payment?.brand && payment.last4
    ? `${payment.brand.toUpperCase()} •••• ${payment.last4}`
    : booking?.paymentProvider === "instapay" ? "InstaPay" : booking?.paymentProvider === "polar" ? "Polar" : null;

  return (
    <SiteShell>
      <section className="mx-auto max-w-xl px-5 pb-20 pt-hero-under-site-header text-center">
        <CheckCircle2 className="mx-auto h-20 w-20 text-emerald-600" />
        <h1 className="mt-5 font-display text-5xl">{t.booking.confirmed}</h1>
        <p className="mt-3 text-ink-muted">{t.booking.confirmedSub}</p>

        {confirmed && booking && (
          <div className="mt-8 rounded-3xl border border-border/70 bg-card p-6 text-start shadow-soft">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-ink-muted">
              <Receipt className="h-4 w-4" />{ar ? "الإيصال" : "Receipt"}
              {(payment?.sandbox || booking.paymentProvider === "sandbox") && (
                <span className="ms-auto rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-900">{ar ? "وضع الاختبار" : "TEST MODE"}</span>
              )}
            </div>
            <dl className="mt-4 space-y-2 text-sm">
              {booking.therapistName && <ReceiptRow k={ar ? "المعالج" : "Therapist"} v={booking.therapistName} />}
              {when && <ReceiptRow k={ar ? "الموعد" : "When"} v={when} />}
              <ReceiptRow k={ar ? "المبلغ" : "Amount"} v={formatPrice(booking.amount, booking.currency, locale)} />
              {method && <ReceiptRow k={ar ? "طريقة الدفع" : "Paid with"} v={method} />}
              {receiptNo && <ReceiptRow k={ar ? "رقم الإيصال" : "Receipt no."} v={receiptNo} mono />}
              {bookingId && <ReceiptRow k={ar ? "رقم الحجز" : "Booking ref"} v={bookingId.slice(0, 8).toUpperCase()} mono />}
            </dl>
          </div>
        )}

        <div className="mt-6 space-y-3 rounded-3xl border border-border/70 bg-card p-6 text-start shadow-soft">
          <Row Icon={Calendar} label={ar ? "أضِف الموعد لتقويمك" : "Add it to your calendar"} sub={ar ? "سنرسل لك تذكيرًا قبل الجلسة." : "We'll also remind you before the session."}
            action={booking?.startsAt ? <button onClick={downloadIcs} className="inline-flex items-center gap-1 rounded-full border border-border px-3 py-1 text-xs font-semibold hover:bg-muted"><Download className="h-3 w-3" />.ics</button> : null} />
          <Row Icon={Video} label={ar ? "غرفة فيديو آمنة جاهزة" : "Secure video room ready"} sub={ar ? "انضم من لوحة التحكم قبل الموعد بـ 10 دقائق." : "Join from your dashboard up to 10 minutes early."} />
          <Row Icon={MessageCircle} label={ar ? "راسل معالجك" : "Message your therapist"} sub={ar ? "يمكنك مشاركة ما تودّ التركيز عليه قبل الجلسة." : "Share what you'd like to focus on before the session."} />
        </div>

        <div className="mt-8 flex flex-wrap justify-center gap-3">
          <Link to="/dashboard/$role/sessions" params={{ role }} className="rounded-full bg-ink px-6 py-3 text-sm font-semibold text-cream shadow-soft">{ar ? "جلساتي" : "My sessions"}</Link>
          <Link to="/dashboard/$role" params={{ role }} className="rounded-full border border-border bg-card px-6 py-3 text-sm font-semibold">{t.nav.dashboard}</Link>
        </div>
        <p className="mt-6 text-xs text-ink-muted">
          {ar ? "تحتاج مساعدة؟" : "Need help?"} <Link to="/contact" className="underline">{ar ? "راسل الدعم" : "Contact support"}</Link>
        </p>
      </section>
    </SiteShell>
  );
}

function ReceiptRow({ k, v, mono }: { k: string; v: string; mono?: boolean }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-ink-muted">{k}</dt>
      <dd className={`text-end font-medium ${mono ? "font-mono" : ""}`} dir={mono ? "ltr" : undefined}>{v}</dd>
    </div>
  );
}

function Row({ Icon, label, sub, action }: { Icon: typeof Calendar; label: string; sub: string; action?: React.ReactNode }) {
  return (
    <div className="flex items-start gap-4">
      <span className="grid h-11 w-11 shrink-0 place-items-center rounded-2xl bg-lavender/60"><Icon className="h-5 w-5" /></span>
      <div className="flex-1">
        <p className="font-semibold">{label}</p>
        <p className="text-sm text-ink-muted">{sub}</p>
      </div>
      {action}
    </div>
  );
}
