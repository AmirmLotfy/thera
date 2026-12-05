import { createFileRoute, useNavigate, Navigate } from "@tanstack/react-router";
import { majorToMinor } from "@/lib/money";
import { effectiveSessionPrice, type PricingMode } from "@/lib/pricing";
import { consumePostLoginRedirect, peekPostLoginRedirect } from "@/lib/auth-redirect";
import { SiteShell } from "@/components/site/SiteShell";
import { useI18n } from "@/i18n/I18nProvider";
import { useAuth } from "@/lib/auth";
import { db, isFirebaseConfigured } from "@/lib/firebase";
import { doc, setDoc, serverTimestamp, addDoc, collection } from "firebase/firestore";
import { Check, Upload, Loader2, X, Phone, HeartHandshake, ShieldCheck, Sparkles } from "lucide-react";
import * as React from "react";
import { uploadFile, uploadErrorMessage, UploadError } from "@/lib/uploads/client";
import {
  ADULT_CONCERNS, AGE_GROUPS, APPROACHES, BUDGETS, CHILD_CONCERNS, FREQUENCY, GENDER_PREF, GOALS,
  PRIOR_THERAPY, SESSION_LANGS, SESSION_LENGTHS, SPECIALTY_OPTIONS, TEEN_CONCERNS, TIME_PREFS,
  WELLBEING_QUESTIONS, scoreWellbeing, type Opt, type WellbeingAnswers,
} from "@/lib/onboarding/options";
import { COMMON_TIMEZONES, WEEKDAY_LABELS, WEEKDAY_ORDER, type WeekdayKey } from "@/lib/availability/schedule";
import { CRISIS_HOTLINES } from "@/lib/ai/prompts";

export const Route = createFileRoute("/onboarding/$role")({
  head: () => ({ meta: [{ title: "Onboarding — Thera" }] }),
  component: OnboardingPage,
});

type PatientRole = "adult" | "parent" | "teen";

type Draft = {
  // Shared
  displayName: string;
  language: "en" | "ar";
  timezone: string;
  phone: string;
  // Patient intake
  age: string;
  concerns: string[];
  goals: string[];
  priorTherapy: string;
  wellbeing: WellbeingAnswers;
  safety: "" | "no" | "yes";
  sessionLanguage: string;
  genderPref: string;
  budget: string;
  times: string[];
  notifEmail: boolean;
  notifPush: boolean;
  note: string;
  // Teen
  guardianAware: boolean;
  guardianEmail: string;
  // Parent
  childName: string;
  childAge: string;
  childGender: string;
  childConcerns: string[];
  childNotes: string;
  // Therapist
  title: string;
  gender: string;
  languages: ("en" | "ar")[];
  licenseNumber: string;
  licenseBody: string;
  yearsExperience: string;
  education: string;
  specialties: string[];
  approaches: string[];
  ageGroups: string[];
  linkedinUrl: string;
  bio: string;
  pricingMode: PricingMode;
  pricePerSession: string;
  hourlyRate: string;
  currency: string;
  sessionMinutes: number;
  days: WeekdayKey[];
  startTime: string;
  endTime: string;
  instapayHandle: string;
  agreeAccurate: boolean;
  agreeEthics: boolean;
};

const HOURS = Array.from({ length: 31 }, (_, i) => {
  const m = 7 * 60 + i * 30;
  return `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
});

function initialDraft(name: string, locale: "en" | "ar"): Draft {
  return {
    displayName: name, language: locale,
    timezone: (typeof Intl !== "undefined" && Intl.DateTimeFormat().resolvedOptions().timeZone) || "Africa/Cairo",
    phone: "", age: "", concerns: [], goals: [], priorTherapy: "", wellbeing: {}, safety: "",
    sessionLanguage: locale === "ar" ? "ar" : "either", genderPref: "any", budget: "any", times: [],
    notifEmail: true, notifPush: true, note: "",
    guardianAware: false, guardianEmail: "",
    childName: "", childAge: "", childGender: "", childConcerns: [], childNotes: "",
    title: "", gender: "", languages: [locale], licenseNumber: "", licenseBody: "", yearsExperience: "",
    education: "", specialties: [], approaches: [], ageGroups: ["adults"], linkedinUrl: "", bio: "",
    pricingMode: "per_session", pricePerSession: "", hourlyRate: "", currency: "EGP", sessionMinutes: 50,
    days: ["0", "1", "2", "3", "4"], startTime: "10:00", endTime: "18:00",
    instapayHandle: "", agreeAccurate: false, agreeEthics: false,
  };
}

type StepId = "about" | "concerns" | "child" | "checkin" | "prefs" | "credentials" | "practice" | "review";

const STEPS: Record<string, StepId[]> = {
  adult: ["about", "concerns", "checkin", "prefs"],
  teen: ["about", "concerns", "checkin", "prefs"],
  parent: ["about", "child", "prefs"],
  therapist: ["about", "credentials", "practice", "review"],
};

const STEP_LABELS: Record<StepId, { en: string; ar: string }> = {
  about: { en: "About you", ar: "عنك" },
  concerns: { en: "What's going on", ar: "ما يشغلك" },
  child: { en: "Your child", ar: "طفلك" },
  checkin: { en: "Check-in", ar: "اطمئنان" },
  prefs: { en: "Preferences", ar: "التفضيلات" },
  credentials: { en: "Credentials", ar: "المؤهلات" },
  practice: { en: "Practice", ar: "العيادة" },
  review: { en: "Review", ar: "المراجعة" },
};

// ─── Page ────────────────────────────────────────────────────────────────────

function OnboardingPage() {
  const { role } = Route.useParams();
  const { t, locale } = useI18n();
  const ar = locale === "ar";
  const { user, profile, configured } = useAuth();
  const nav = useNavigate();
  const o = t.onboarding;

  const storageKey = `thera:onboarding:${role}`;
  const [draft, setDraftState] = React.useState<Draft>(() => initialDraft(profile?.displayName ?? user?.displayName ?? "", locale as "en" | "ar"));
  const [step, setStep] = React.useState(0);
  const [touched, setTouched] = React.useState(false);
  const [finishing, setFinishing] = React.useState(false);
  const [finishError, setFinishError] = React.useState<string | null>(null);
  const [cvFile, setCvFile] = React.useState<File | null>(null);

  // Restore an unfinished draft (e.g. after a refresh).
  React.useEffect(() => {
    try {
      const raw = sessionStorage.getItem(storageKey);
      if (raw) setDraftState((d) => ({ ...d, ...JSON.parse(raw) }));
    } catch { /* ignore */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  React.useEffect(() => {
    if (!draft.displayName && (profile?.displayName || user?.displayName)) {
      setDraftState((d) => ({ ...d, displayName: profile?.displayName ?? user?.displayName ?? "" }));
    }
  }, [profile?.displayName, user?.displayName, draft.displayName]);

  const set = React.useCallback(<K extends keyof Draft>(key: K, value: Draft[K]) => {
    setDraftState((d) => {
      const next = { ...d, [key]: value };
      try { sessionStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  }, [storageKey]);

  const toggle = (key: "concerns" | "goals" | "times" | "childConcerns" | "specialties" | "approaches" | "ageGroups", id: string, max = 99) => {
    const list = draft[key] as string[];
    set(key, (list.includes(id) ? list.filter((x) => x !== id) : list.length >= max ? list : [...list, id]) as never);
  };

  const steps = STEPS[role] ?? STEPS.adult;
  const current = steps[step];
  const last = step === steps.length - 1;
  const isPatient = role === "adult" || role === "parent" || role === "teen";
  const wellbeing = scoreWellbeing(draft.wellbeing);

  if (role === "therapist" && configured && user && !user.emailVerified) {
    return <Navigate to="/auth/verify-email" />;
  }
  if (!STEPS[role]) return <Navigate to="/auth/role" />;

  // ── Per-step validation ──
  function stepError(id: StepId): string | null {
    switch (id) {
      case "about":
        if (draft.displayName.trim().length < 2) return ar ? "اكتب اسمك." : "Please enter your name.";
        if (role === "teen") {
          const a = Number(draft.age);
          if (!a || a < 13 || a > 17) return ar ? "خدمة المراهقين للأعمار ١٣–١٧." : "Teen accounts are for ages 13–17.";
          if (!draft.guardianAware) return ar ? "يجب أن يكون ولي أمرك على علم بالتسجيل." : "A parent or guardian needs to know you're signing up.";
          if (draft.guardianEmail && !/^\S+@\S+\.\S+$/.test(draft.guardianEmail)) return ar ? "بريد ولي الأمر غير صحيح." : "Guardian email looks invalid.";
        }
        if (role === "adult" && draft.age && Number(draft.age) < 18) return ar ? "إن كان عمرك أقل من ١٨ اختر حساب المراهقين." : "If you're under 18, please choose a Teen account.";
        if (role === "therapist" && draft.languages.length === 0) return ar ? "اختر لغة واحدة على الأقل." : "Pick at least one session language.";
        return null;
      case "concerns":
        if (draft.concerns.length === 0) return ar ? "اختر موضوعًا واحدًا على الأقل." : "Pick at least one topic.";
        return null;
      case "checkin":
        if (WELLBEING_QUESTIONS.some((q) => draft.wellbeing[q.id as keyof WellbeingAnswers] == null)) return ar ? "أجب عن الأسئلة الأربعة." : "Please answer all four questions.";
        if (!draft.safety) return ar ? "أجب عن سؤال الأمان." : "Please answer the safety question.";
        return null;
      case "child": {
        const a = Number(draft.childAge);
        if (draft.childName.trim().length < 2) return ar ? "اكتب اسم طفلك." : "Enter your child's name.";
        if (!a || a < 3 || a > 17) return ar ? "عمر الطفل من ٣ إلى ١٧." : "Child age should be 3–17.";
        if (draft.childConcerns.length === 0) return ar ? "اختر موضوعًا واحدًا على الأقل." : "Pick at least one area.";
        return null;
      }
      case "credentials":
        if (draft.licenseNumber.trim().length < 3) return ar ? "رقم الترخيص مطلوب." : "License / registration number is required.";
        if (!draft.yearsExperience || Number(draft.yearsExperience) < 0) return ar ? "اذكر سنوات الخبرة." : "Enter your years of experience.";
        if (draft.specialties.length === 0) return ar ? "اختر تخصصًا واحدًا على الأقل." : "Pick at least one specialty.";
        if (draft.ageGroups.length === 0) return ar ? "اختر الفئات العمرية التي تعمل معها." : "Pick the age groups you work with.";
        if (draft.linkedinUrl && !/^https?:\/\//.test(draft.linkedinUrl)) return ar ? "رابط LinkedIn يجب أن يبدأ بـ https://" : "LinkedIn link should start with https://";
        return null;
      case "practice": {
        const p = Number(draft.pricingMode === "hourly" ? draft.hourlyRate : draft.pricePerSession);
        if (!p || p < 50) {
          return draft.pricingMode === "hourly"
            ? (ar ? "حدد سعر الساعة (٥٠ على الأقل)." : "Set your hourly rate (at least 50).")
            : (ar ? "حدد سعر الجلسة (٥٠ على الأقل)." : "Set your session price (at least 50).");
        }
        if (draft.bio.trim().length < 80) return ar ? `النبذة قصيرة (${draft.bio.trim().length}/80 حرفًا).` : `Bio is too short (${draft.bio.trim().length}/80 characters).`;
        if (draft.days.length === 0) return ar ? "اختر يوم عمل واحدًا على الأقل." : "Pick at least one working day.";
        if (draft.endTime <= draft.startTime) return ar ? "وقت الانتهاء يجب أن يكون بعد البداية." : "End time must be after start time.";
        return null;
      }
      case "review":
        if (!draft.agreeAccurate || !draft.agreeEthics) return ar ? "يرجى الموافقة على الإقرارين." : "Please confirm both statements.";
        return null;
      default:
        return null;
    }
  }
  const currentError = stepError(current);

  function next() {
    setTouched(true);
    if (currentError) return;
    setTouched(false);
    setStep((s) => Math.min(steps.length - 1, s + 1));
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  async function finish() {
    setTouched(true);
    setFinishError(null);
    const firstBad = steps.findIndex((s) => stepError(s));
    if (firstBad !== -1) { setStep(firstBad); return; }
    if (!user) { setFinishError(ar ? "يرجى تسجيل الدخول للمتابعة." : "Please sign in to continue."); return; }
    if (role === "therapist" && !user.emailVerified) { void nav({ to: "/auth/verify-email" }); return; }

    setFinishing(true);
    try {
      const uid = user.uid;
      const canWrite = isFirebaseConfigured && !!db;
      const budget = BUDGETS.find((b) => b.id === draft.budget);
      const intake = isPatient ? {
        role,
        concerns: role === "parent" ? draft.childConcerns : draft.concerns,
        goals: draft.goals,
        priorTherapy: draft.priorTherapy || null,
        sessionLanguage: draft.sessionLanguage,
        genderPref: draft.genderPref,
        budgetMaxEgp: budget?.max ?? null,
        preferredTimes: draft.times,
        ageGroup: role === "parent" ? "children" : role === "teen" ? "teens" : "adults",
        ...(role !== "parent" ? {
          wellbeing: { ...draft.wellbeing, ...wellbeing },
          safetyConcern: draft.safety === "yes",
        } : {}),
        completedAt: new Date().toISOString(),
      } : null;

      const userData: Record<string, unknown> = {
        onboardingCompleted: true,
        language: draft.language,
        timezone: draft.timezone,
        displayName: draft.displayName.trim(),
        phone: draft.phone.trim() || null,
        notifPrefs: { email: draft.notifEmail, push: draft.notifPush },
        updatedAt: new Date(),
      };
      if (intake) {
        userData.intake = intake;
        userData.concerns = intake.concerns; // legacy field read by older screens
        if (role === "teen") {
          userData.age = Number(draft.age);
          userData.guardian = { aware: draft.guardianAware, email: draft.guardianEmail.trim() || null };
        }
        if (role === "adult" && draft.age) userData.age = Number(draft.age);
      }
      if (draft.note.trim()) userData.onboardingNote = draft.note.trim().slice(0, 1000);
      if (role === "therapist") userData.therapistApplicationStatus = "submitted";

      let cvUrl: string | null = null;
      let cvUploadId: string | null = null;
      if (role === "therapist" && cvFile) {
        const up = await uploadFile(cvFile, "cv");
        cvUrl = up.url;
        cvUploadId = up.id;
      }

      if (canWrite) {
        if (role === "parent") {
          const childAge = Number(draft.childAge);
          const childRef = await addDoc(collection(db!, "children"), {
            parentUid: uid,
            name: draft.childName.trim(),
            dob: `${new Date().getFullYear() - childAge}-01-01`,
            age: childAge,
            gender: draft.childGender || null,
            concerns: draft.childConcerns,
            notes: draft.childNotes.trim() || null,
            createdAt: serverTimestamp(),
          });
          userData.childrenIds = [childRef.id];
          userData.childId = childRef.id;
        }
        await setDoc(doc(db!, "users", uid), userData, { merge: true });

        if (role === "therapist") {
          await setDoc(doc(db!, "therapistApplications", uid), {
            id: uid,
            uid,
            displayName: draft.displayName.trim(),
            email: user.email ?? "",
            phone: draft.phone.trim() || null,
            title: draft.title.trim() || null,
            gender: draft.gender || null,
            bio: draft.bio.trim(),
            specialty: draft.specialties[0],
            specialties: draft.specialties,
            approaches: draft.approaches,
            ageGroups: draft.ageGroups,
            yearsExperience: Number(draft.yearsExperience) || 0,
            licenseNumber: draft.licenseNumber.trim(),
            license: draft.licenseNumber.trim(),
            licenseBody: draft.licenseBody.trim() || null,
            education: draft.education.split("\n").map((s) => s.trim()).filter(Boolean).slice(0, 6),
            linkedinUrl: draft.linkedinUrl.trim() || null,
            cvPath: cvUrl,
            cvUploadId,
            languages: draft.languages,
            pricingMode: draft.pricingMode,
            hourlyRate: draft.pricingMode === "hourly" ? majorToMinor(Number(draft.hourlyRate) || 0) : null,
            pricePerSession: effectiveSessionPrice({
              pricingMode: draft.pricingMode,
              hourlyRate: majorToMinor(Number(draft.hourlyRate) || 0),
              pricePerSession: majorToMinor(Number(draft.pricePerSession) || 0),
              sessionMinutes: draft.sessionMinutes,
            }),
            currency: draft.currency,
            sessionMinutes: draft.sessionMinutes,
            format: "online",
            timezone: draft.timezone,
            schedule: {
              timezone: draft.timezone,
              slotMinutes: draft.sessionMinutes === 45 ? 45 : 60,
              horizonDays: 28,
              minNoticeHours: 12,
              weekly: Object.fromEntries(draft.days.map((d) => [d, [{ start: draft.startTime, end: draft.endTime }]])),
              blockedDates: [],
            },
            instapay: draft.instapayHandle.trim() ? { handle: draft.instapayHandle.trim(), recipientName: draft.displayName.trim() } : null,
            status: "submitted",
            createdAt: serverTimestamp(),
          });
        }
      }
      try { sessionStorage.removeItem(storageKey); } catch { /* ignore */ }

      if (role === "therapist") {
        await nav({ to: "/dashboard/$role/pending", params: { role: "therapist" } });
        return;
      }
      const bookReturn = peekPostLoginRedirect();
      if (bookReturn && /^\/(book|therapists|checkout)\//.test(bookReturn)) {
        consumePostLoginRedirect();
        window.location.assign(bookReturn);
        return;
      }
      await nav({ to: "/dashboard/$role/find", params: { role } });
    } catch (err) {
      console.error("onboarding finish", err);
      setFinishError(err instanceof UploadError
        ? uploadErrorMessage(err.code, locale as "en" | "ar")
        : ar ? "تعذّر حفظ بياناتك. حاول مرة أخرى." : "We couldn't save your information. Please try again.");
    } finally {
      setFinishing(false);
    }
  }

  const titles: Record<string, string> = { adult: o.titleAdult, parent: o.titleParent, teen: o.titleTeen, therapist: o.titleTherapist };

  return (
    <SiteShell>
      <section className="mx-auto max-w-2xl px-5 pb-24 pt-hero-under-site-header md:px-8">
        <p className="text-xs font-semibold uppercase tracking-[0.25em] text-ink-muted">{o.eyebrow}</p>
        <h1 className="mt-3 font-display text-4xl md:text-5xl">{titles[role] ?? o.defaultTitle}</h1>
        <p className="mt-2 text-sm text-ink-muted">
          {role === "therapist"
            ? (ar ? "٤ خطوات قصيرة. يراجع فريقنا الطلبات خلال ٤٨ ساعة." : "4 short steps. Our team reviews applications within 48 hours.")
            : (ar ? "إجاباتك سرية وتساعدنا على اقتراح المعالج الأنسب لك." : "Your answers are private and help us suggest the right therapist for you.")}
        </p>

        {/* Progress */}
        <div className="mt-8">
          <div className="h-1.5 overflow-hidden rounded-full bg-muted">
            <div className="h-full rounded-full bg-ink transition-all duration-500" style={{ width: `${((step + 1) / steps.length) * 100}%` }} />
          </div>
          <ol className="mt-3 flex justify-between gap-2 text-xs">
            {steps.map((s, i) => (
              <li key={s}>
                <button
                  type="button"
                  disabled={i > step}
                  onClick={() => setStep(i)}
                  className={`inline-flex items-center gap-1.5 ${i === step ? "font-semibold text-foreground" : i < step ? "text-ink-muted hover:text-foreground" : "text-ink-muted/60"}`}
                >
                  <span className={`grid h-5 w-5 place-items-center rounded-full text-[10px] ${i < step ? "bg-ink text-cream" : i === step ? "border border-ink" : "border border-border"}`}>
                    {i < step ? <Check className="h-3 w-3" /> : i + 1}
                  </span>
                  <span className="hidden sm:inline">{ar ? STEP_LABELS[s].ar : STEP_LABELS[s].en}</span>
                </button>
              </li>
            ))}
          </ol>
        </div>

        <div className="mt-6 space-y-6 rounded-3xl border border-border/70 bg-card p-6 shadow-soft md:p-8">
          {current === "about" && (
            <>
              <Field label={ar ? "الاسم الذي تحب أن نناديك به" : "What should we call you?"}>
                <input className="input" value={draft.displayName} onChange={(e) => set("displayName", e.target.value)} placeholder={o.namePh} autoComplete="name" />
              </Field>
              {role === "therapist" && (
                <div className="grid gap-4 sm:grid-cols-2">
                  <Field label={ar ? "اللقب المهني" : "Professional title"}>
                    <input className="input" value={draft.title} onChange={(e) => set("title", e.target.value)} placeholder={ar ? "مثال: أخصائية نفسية إكلينيكية" : "e.g. Clinical Psychologist"} />
                  </Field>
                  <Field label={ar ? "النوع" : "Gender"} hint={ar ? "يساعد المرضى الذين لديهم تفضيل." : "Helps patients who have a preference."}>
                    <Segmented value={draft.gender} onChange={(v) => set("gender", v)} ar={ar} options={[{ id: "female", en: "Female", ar: "أنثى" }, { id: "male", en: "Male", ar: "ذكر" }]} />
                  </Field>
                </div>
              )}
              {(role === "teen" || role === "adult") && (
                <Field label={ar ? "عمرك" : "Your age"} hint={role === "adult" ? (ar ? "اختياري" : "Optional") : undefined}>
                  <input className="input max-w-[8rem]" type="number" inputMode="numeric" min={role === "teen" ? 13 : 18} max={role === "teen" ? 17 : 100} value={draft.age} onChange={(e) => set("age", e.target.value)} />
                </Field>
              )}
              {role === "teen" && (
                <div className="space-y-3 rounded-2xl bg-lavender/25 p-4">
                  <p className="flex items-center gap-2 text-sm font-semibold"><ShieldCheck className="h-4 w-4" />{ar ? "ولي الأمر" : "Parent or guardian"}</p>
                  <Check2 checked={draft.guardianAware} onChange={(v) => set("guardianAware", v)}
                    label={ar ? "ولي أمري يعلم أنني أستخدم ثيرا ووافق على ذلك." : "My parent/guardian knows I'm using Thera and is okay with it."} />
                  <Field label={ar ? "بريد ولي الأمر (اختياري)" : "Guardian's email (optional)"}>
                    <input className="input" type="email" dir="ltr" value={draft.guardianEmail} onChange={(e) => set("guardianEmail", e.target.value)} placeholder="parent@example.com" />
                  </Field>
                  <p className="text-xs text-ink-muted">{ar ? "ما تقوله لمعالجك يبقى سريًا، إلا إذا كانت سلامتك في خطر." : "What you share with your therapist stays private — unless your safety is at risk."}</p>
                </div>
              )}
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={ar ? "لغة الموقع" : "Site language"}>
                  <Segmented value={draft.language} onChange={(v) => set("language", v as "en" | "ar")} ar={ar} options={[{ id: "ar", en: "العربية", ar: "العربية" }, { id: "en", en: "English", ar: "English" }]} />
                </Field>
                <Field label={o.tzLabel}>
                  <select className="input" value={draft.timezone} onChange={(e) => set("timezone", e.target.value)}>
                    {Array.from(new Set([draft.timezone, ...COMMON_TIMEZONES])).map((tz) => <option key={tz} value={tz}>{tz.replace(/_/g, " ")}</option>)}
                  </select>
                </Field>
              </div>
              {role === "therapist" && (
                <Field label={ar ? "لغات الجلسات" : "Session languages"}>
                  <Chips options={[{ id: "ar", en: "Arabic", ar: "العربية" }, { id: "en", en: "English", ar: "الإنجليزية" }]} selected={draft.languages}
                    onToggle={(id) => set("languages", (draft.languages.includes(id as "en") ? draft.languages.filter((l) => l !== id) : [...draft.languages, id]) as ("en" | "ar")[])} ar={ar} />
                </Field>
              )}
              <Field label={ar ? "رقم الهاتف (اختياري)" : "Phone (optional)"} hint={ar ? "لتذكيرات الجلسات فقط." : "Only used for session reminders."}>
                <input className="input" type="tel" dir="ltr" inputMode="tel" value={draft.phone} onChange={(e) => set("phone", e.target.value)} placeholder="+20 1xx xxx xxxx" />
              </Field>
            </>
          )}

          {current === "concerns" && (
            <>
              <Field label={role === "teen" ? (ar ? "ما الذي يشغلك هذه الأيام؟" : "What's been on your mind lately?") : (ar ? "ما الذي تودّ العمل عليه؟" : "What would you like support with?")} hint={ar ? "اختر كل ما ينطبق" : "Choose all that apply"}>
                <Chips options={role === "teen" ? TEEN_CONCERNS : ADULT_CONCERNS} selected={draft.concerns} onToggle={(id) => toggle("concerns", id)} ar={ar} />
              </Field>
              <Field label={ar ? "ما الذي تتمنى أن يتغير؟" : "What do you hope will change?"} hint={ar ? "حتى ٣ اختيارات" : "Up to 3"}>
                <Chips options={GOALS} selected={draft.goals} onToggle={(id) => toggle("goals", id, 3)} ar={ar} />
              </Field>
              <Field label={ar ? "هل جرّبت العلاج النفسي من قبل؟" : "Have you tried therapy before?"}>
                <Segmented value={draft.priorTherapy} onChange={(v) => set("priorTherapy", v)} options={PRIOR_THERAPY} ar={ar} />
              </Field>
            </>
          )}

          {current === "child" && (
            <>
              <div className="grid gap-4 sm:grid-cols-[1fr_8rem]">
                <Field label={o.childNameLabel}>
                  <input className="input" placeholder={o.childNamePh} value={draft.childName} onChange={(e) => set("childName", e.target.value)} />
                </Field>
                <Field label={o.childAgeLabel}>
                  <input className="input" type="number" inputMode="numeric" min={3} max={17} value={draft.childAge} onChange={(e) => set("childAge", e.target.value)} />
                </Field>
              </div>
              <Field label={ar ? "النوع" : "Gender"} hint={ar ? "اختياري" : "Optional"}>
                <Segmented value={draft.childGender} onChange={(v) => set("childGender", v)} ar={ar} options={[{ id: "girl", en: "Girl", ar: "بنت" }, { id: "boy", en: "Boy", ar: "ولد" }, { id: "", en: "Prefer not to say", ar: "أفضّل عدم الذكر" }]} />
              </Field>
              <Field label={ar ? "ما الذي يقلقك بخصوص طفلك؟" : "What are you noticing in your child?"} hint={ar ? "اختر كل ما ينطبق" : "Choose all that apply"}>
                <Chips options={CHILD_CONCERNS} selected={draft.childConcerns} onToggle={(id) => toggle("childConcerns", id)} ar={ar} />
              </Field>
              <Field label={ar ? "ما الذي تتمنى أن يتغير؟" : "What do you hope will change?"} hint={ar ? "حتى ٣ اختيارات" : "Up to 3"}>
                <Chips options={GOALS.filter((g) => g.id !== "decision")} selected={draft.goals} onToggle={(id) => toggle("goals", id, 3)} ar={ar} />
              </Field>
              <Field label={ar ? "أي شيء آخر يفيد المعالج؟" : "Anything else the therapist should know?"} hint={ar ? "اختياري — مثل التشخيصات السابقة أو المدرسة" : "Optional — e.g. past diagnoses, school context"}>
                <textarea className="input" rows={3} value={draft.childNotes} onChange={(e) => set("childNotes", e.target.value)} maxLength={800} />
              </Field>
            </>
          )}

          {current === "checkin" && (
            <>
              <div>
                <p className="font-semibold">{ar ? "خلال الأسبوعين الماضيين، كم مرة أزعجك ما يلي؟" : "Over the last 2 weeks, how often have you been bothered by…"}</p>
                <p className="mt-1 text-xs text-ink-muted">{ar ? "هذا ليس تشخيصًا — فقط يساعد معالجك على فهم ما تمر به." : "This isn't a diagnosis — it just helps your therapist understand where you are."}</p>
              </div>
              {WELLBEING_QUESTIONS.map((q) => (
                <div key={q.id} className="space-y-2">
                  <p className="text-sm">{ar ? q.ar : q.en}</p>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
                    {FREQUENCY.map((f) => {
                      const active = draft.wellbeing[q.id as keyof WellbeingAnswers] === Number(f.id);
                      return (
                        <button key={f.id} type="button" onClick={() => set("wellbeing", { ...draft.wellbeing, [q.id]: Number(f.id) })}
                          className={`rounded-xl border px-2 py-2 text-xs transition ${active ? "border-ink bg-ink text-cream" : "border-border hover:bg-muted"}`}>
                          {ar ? f.ar : f.en}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ))}
              <div className="space-y-2 border-t border-border/60 pt-5">
                <p className="text-sm font-semibold">
                  {ar ? "خلال الأسبوعين الماضيين، هل راودتك أفكار بإيذاء نفسك أو أنك ستكون أفضل حالًا لو لم تكن موجودًا؟" : "In the last 2 weeks, have you had thoughts of hurting yourself, or that you'd be better off not being here?"}
                </p>
                <Segmented value={draft.safety} onChange={(v) => set("safety", v as Draft["safety"])} ar={ar} options={[{ id: "no", en: "No", ar: "لا" }, { id: "yes", en: "Yes", ar: "نعم" }]} />
              </div>
              {draft.safety === "yes" && <CrisisCard ar={ar} teen={role === "teen"} />}
              {draft.safety === "no" && wellbeing.elevated && (
                <div className="flex items-start gap-3 rounded-2xl bg-sky/20 p-4 text-sm">
                  <HeartHandshake className="mt-0.5 h-5 w-5 shrink-0" />
                  <p>{ar ? "يبدو أن الفترة الماضية كانت صعبة عليك. شكرًا لصدقك — التحدث مع معالج خطوة جيدة جدًا." : "It sounds like things have been hard lately. Thank you for being honest — talking to a therapist is a really good step."}</p>
                </div>
              )}
            </>
          )}

          {current === "prefs" && (
            <>
              <Field label={ar ? "لغة الجلسة" : "Session language"}>
                <Segmented value={draft.sessionLanguage} onChange={(v) => set("sessionLanguage", v)} options={SESSION_LANGS} ar={ar} />
              </Field>
              <Field label={ar ? "تفضيل نوع المعالج" : "Therapist preference"}>
                <Segmented value={draft.genderPref} onChange={(v) => set("genderPref", v)} options={GENDER_PREF} ar={ar} />
              </Field>
              <Field label={ar ? "الميزانية لكل جلسة" : "Budget per session"}>
                <Segmented value={draft.budget} onChange={(v) => set("budget", v)} options={BUDGETS} ar={ar} />
              </Field>
              <Field label={ar ? "الأوقات المناسبة لك" : "Times that usually work"} hint={ar ? "اختياري" : "Optional"}>
                <Chips options={TIME_PREFS} selected={draft.times} onToggle={(id) => toggle("times", id)} ar={ar} />
              </Field>
              <Field label={o.reminderLabel}>
                <div className="grid gap-2 sm:grid-cols-2">
                  <Check2 checked={draft.notifEmail} onChange={(v) => set("notifEmail", v)} label={o.reminderEmail} />
                  <Check2 checked={draft.notifPush} onChange={(v) => set("notifPush", v)} label={o.reminderPush} />
                </div>
              </Field>
              <Field label={o.anythingLabel} hint={ar ? "اختياري" : "Optional"}>
                <textarea className="input" rows={3} placeholder={o.anythingPh} value={draft.note} onChange={(e) => set("note", e.target.value)} maxLength={1000} />
              </Field>
            </>
          )}

          {current === "credentials" && (
            <>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field label={ar ? "رقم الترخيص / القيد" : "License / registration no."}>
                  <input className="input" dir="ltr" value={draft.licenseNumber} onChange={(e) => set("licenseNumber", e.target.value)} placeholder={o.licensePh} />
                </Field>
                <Field label={ar ? "الجهة المانحة" : "Issuing body"} hint={ar ? "اختياري" : "Optional"}>
                  <input className="input" value={draft.licenseBody} onChange={(e) => set("licenseBody", e.target.value)} placeholder={ar ? "مثال: نقابة المهن الطبية" : "e.g. Egyptian Medical Syndicate"} />
                </Field>
                <Field label={o.expLabel}>
                  <input className="input max-w-[8rem]" type="number" inputMode="numeric" min={0} max={60} value={draft.yearsExperience} onChange={(e) => set("yearsExperience", e.target.value)} />
                </Field>
                <Field label={o.linkedinLabel} hint={ar ? "اختياري" : "Optional"}>
                  <input className="input" type="url" dir="ltr" value={draft.linkedinUrl} onChange={(e) => set("linkedinUrl", e.target.value)} placeholder="https://linkedin.com/in/…" />
                </Field>
              </div>
              <Field label={ar ? "المؤهلات العلمية" : "Education"} hint={ar ? "مؤهل في كل سطر" : "One degree per line"}>
                <textarea className="input" rows={2} value={draft.education} onChange={(e) => set("education", e.target.value)} placeholder={ar ? "ماجستير علم النفس الإكلينيكي — جامعة القاهرة" : "MSc Clinical Psychology — Cairo University"} />
              </Field>
              <Field label={ar ? "التخصصات" : "Specialties"} hint={ar ? "حتى ٦" : "Up to 6"}>
                <Chips options={SPECIALTY_OPTIONS} selected={draft.specialties} onToggle={(id) => toggle("specialties", id, 6)} ar={ar} />
              </Field>
              <Field label={ar ? "الأساليب العلاجية" : "Therapeutic approaches"} hint={ar ? "اختياري" : "Optional"}>
                <Chips options={APPROACHES} selected={draft.approaches} onToggle={(id) => toggle("approaches", id)} ar={ar} />
              </Field>
              <Field label={ar ? "الفئات التي تعمل معها" : "Who you work with"}>
                <Chips options={AGE_GROUPS} selected={draft.ageGroups} onToggle={(id) => toggle("ageGroups", id)} ar={ar} />
              </Field>
              <Field label={o.cvLabel} hint={ar ? "PDF حتى ٥ ميجابايت — اختياري لكنه يسرّع المراجعة" : "PDF up to 5 MB — optional, but speeds up review"}>
                {cvFile ? (
                  <div className="flex items-center gap-3 rounded-2xl border border-border bg-background px-4 py-3 text-sm">
                    <span className="flex-1 truncate">{cvFile.name}</span>
                    <button type="button" onClick={() => setCvFile(null)} aria-label={ar ? "إزالة" : "Remove"} className="text-ink-muted hover:text-destructive"><X className="h-4 w-4" /></button>
                  </div>
                ) : (
                  <label className="inline-flex cursor-pointer items-center gap-2 rounded-2xl border-2 border-dashed border-border bg-background px-4 py-3 text-sm text-ink-muted hover:bg-muted">
                    <Upload className="h-4 w-4" />{o.cvBtn}
                    <input type="file" accept="application/pdf,.pdf" className="sr-only" onChange={(e) => {
                      const f = e.target.files?.[0] ?? null;
                      if (f && (f.type !== "application/pdf" || f.size > 5 * 1024 * 1024)) {
                        setFinishError(ar ? "يُقبل ملف PDF حتى ٥ ميجابايت فقط." : "Only PDF files up to 5 MB are accepted.");
                        return;
                      }
                      setFinishError(null);
                      setCvFile(f);
                    }} />
                  </label>
                )}
              </Field>
            </>
          )}

          {current === "practice" && (
            <>
              <div className="space-y-2">
                <p className="text-sm font-semibold">{ar ? "طريقة التسعير" : "How do you charge?"}</p>
                <div className="grid gap-2 sm:grid-cols-2" role="radiogroup">
                  {([
                    ["per_session", ar ? "سعر ثابت للجلسة" : "Fixed price per session", ar ? "سعر واحد لكل جلسة مهما كانت مدتها." : "One price for each session."],
                    ["hourly", ar ? "سعر بالساعة" : "Hourly rate", ar ? "يُحسب سعر الجلسة تلقائيًا حسب مدتها." : "Session price is prorated from your hourly rate."],
                  ] as const).map(([id, title, sub]) => (
                    <button key={id} type="button" role="radio" aria-checked={draft.pricingMode === id} onClick={() => set("pricingMode", id)}
                      className={`rounded-2xl border p-3 text-start transition-colors ${draft.pricingMode === id ? "border-ink bg-ink text-cream" : "border-border bg-background hover:bg-muted"}`}>
                      <span className="block text-sm font-semibold">{title}</span>
                      <span className={`block text-xs ${draft.pricingMode === id ? "text-cream/80" : "text-ink-muted"}`}>{sub}</span>
                    </button>
                  ))}
                </div>
              </div>
              <div className="grid gap-4 sm:grid-cols-3">
                {draft.pricingMode === "hourly" ? (
                  <Field label={ar ? "السعر بالساعة" : "Hourly rate"}>
                    <input className="input" type="number" inputMode="numeric" min={50} value={draft.hourlyRate} onChange={(e) => set("hourlyRate", e.target.value)} placeholder="900" />
                    {Number(draft.hourlyRate) > 0 && (
                      <p className="mt-1.5 text-xs text-ink-muted">
                        = {Math.round(Number(draft.hourlyRate) * draft.sessionMinutes / 60).toLocaleString(ar ? "ar-EG" : "en-US")} {draft.currency} {ar ? "لكل جلسة" : "per session"} ({draft.sessionMinutes} {ar ? "د" : "min"})
                      </p>
                    )}
                  </Field>
                ) : (
                  <Field label={ar ? "سعر الجلسة" : "Session price"}>
                    <input className="input" type="number" inputMode="numeric" min={50} value={draft.pricePerSession} onChange={(e) => set("pricePerSession", e.target.value)} placeholder="800" />
                  </Field>
                )}
                <Field label={ar ? "العملة" : "Currency"}>
                  <select className="input" value={draft.currency} onChange={(e) => set("currency", e.target.value)}>
                    {["EGP", "SAR", "AED", "USD"].map((c) => <option key={c} value={c}>{c}</option>)}
                  </select>
                </Field>
                <Field label={ar ? "مدة الجلسة" : "Session length"}>
                  <select className="input" value={draft.sessionMinutes} onChange={(e) => set("sessionMinutes", Number(e.target.value))}>
                    {SESSION_LENGTHS.map((m) => <option key={m} value={m}>{m} {ar ? "دقيقة" : "min"}</option>)}
                  </select>
                </Field>
              </div>
              <Field label={ar ? "نبذة للمرضى" : "Bio for patients"} hint={ar ? `${draft.bio.trim().length}/80 حرف على الأقل — بأسلوبك، ولمن تساعد، وكيف تبدو الجلسة الأولى.` : `${draft.bio.trim().length}/80+ characters — your style, who you help, and what a first session looks like.`}>
                <textarea className="input" rows={5} value={draft.bio} onChange={(e) => set("bio", e.target.value)} maxLength={1500}
                  placeholder={ar ? "أعمل مع البالغين الذين يعانون من القلق وضغوط العمل باستخدام العلاج المعرفي السلوكي…" : "I work with adults facing anxiety and burnout using CBT and mindfulness. Our first session is about getting to know you…"} />
              </Field>
              <div className="space-y-3 rounded-2xl bg-muted/40 p-4">
                <p className="text-sm font-semibold">{ar ? "ساعات العمل الأسبوعية" : "Weekly working hours"}</p>
                <p className="text-xs text-ink-muted">{ar ? "سننشئ مواعيدك القابلة للحجز تلقائيًا عند الموافقة. يمكنك تعديلها لاحقًا من «جدولي»." : "We'll create your bookable slots automatically once approved. You can fine-tune them later in Schedule."}</p>
                <div className="flex flex-wrap gap-2">
                  {WEEKDAY_ORDER.map((d) => {
                    const on = draft.days.includes(d);
                    return (
                      <button key={d} type="button" onClick={() => set("days", on ? draft.days.filter((x) => x !== d) : [...draft.days, d])}
                        className={`rounded-full px-3 py-1.5 text-sm ${on ? "bg-ink text-cream" : "border border-border bg-background"}`}>
                        {ar ? WEEKDAY_LABELS[d].shortAr : WEEKDAY_LABELS[d].short}
                      </button>
                    );
                  })}
                </div>
                <div className="flex items-center gap-3 text-sm">
                  <select className="input max-w-[8rem]" value={draft.startTime} onChange={(e) => set("startTime", e.target.value)}>{HOURS.map((h) => <option key={h}>{h}</option>)}</select>
                  <span className="text-ink-muted">{ar ? "إلى" : "to"}</span>
                  <select className="input max-w-[8rem]" value={draft.endTime} onChange={(e) => set("endTime", e.target.value)}>{HOURS.map((h) => <option key={h}>{h}</option>)}</select>
                </div>
              </div>
              <Field label={ar ? "عنوان InstaPay" : "InstaPay address"} hint={ar ? "اختياري — ليدفع لك المرضى مباشرة" : "Optional — lets patients pay you directly"}>
                <input className="input" dir="ltr" value={draft.instapayHandle} onChange={(e) => set("instapayHandle", e.target.value)} placeholder="name@instapay" />
              </Field>
            </>
          )}

          {current === "review" && (
            <>
              <div className="rounded-2xl bg-muted/40 p-5 text-sm">
                <p className="flex items-center gap-2 font-display text-xl"><Sparkles className="h-4 w-4" />{draft.title ? `${draft.displayName}, ${draft.title}` : draft.displayName}</p>
                <dl className="mt-3 grid gap-x-6 gap-y-2 sm:grid-cols-2">
                  <Summary k={ar ? "الترخيص" : "License"} v={draft.licenseNumber} />
                  <Summary k={ar ? "الخبرة" : "Experience"} v={`${draft.yearsExperience} ${ar ? "سنوات" : "years"}`} />
                  <Summary k={ar ? "السعر" : "Price"} v={draft.pricingMode === "hourly"
                    ? `${draft.hourlyRate} ${draft.currency} / ${ar ? "ساعة" : "hr"} → ${Math.round(Number(draft.hourlyRate) * draft.sessionMinutes / 60)} ${draft.currency} · ${draft.sessionMinutes} ${ar ? "د" : "min"}`
                    : `${draft.pricePerSession} ${draft.currency} · ${draft.sessionMinutes} ${ar ? "د" : "min"}`} />
                  <Summary k={ar ? "اللغات" : "Languages"} v={draft.languages.map((l) => (l === "ar" ? (ar ? "العربية" : "Arabic") : (ar ? "الإنجليزية" : "English"))).join(" · ")} />
                  <Summary k={ar ? "الأيام" : "Days"} v={`${WEEKDAY_ORDER.filter((d) => draft.days.includes(d)).map((d) => (ar ? WEEKDAY_LABELS[d].shortAr : WEEKDAY_LABELS[d].short)).join(" ")} · ${draft.startTime}–${draft.endTime}`} />
                  <Summary k={ar ? "السيرة الذاتية" : "CV"} v={cvFile ? cvFile.name : (ar ? "غير مرفقة" : "Not attached")} />
                </dl>
                <div className="mt-3 flex flex-wrap gap-1.5">
                  {draft.specialties.map((s) => <span key={s} className="rounded-full bg-card px-2.5 py-1 text-xs">{SPECIALTY_OPTIONS.find((x) => x.id === s)?.[ar ? "ar" : "en"]}</span>)}
                </div>
              </div>
              <Check2 checked={draft.agreeAccurate} onChange={(v) => set("agreeAccurate", v)}
                label={ar ? "أقر بأن كل المعلومات صحيحة وأنني مرخّص لممارسة العلاج النفسي." : "I confirm this information is accurate and I'm licensed to practise."} />
              <Check2 checked={draft.agreeEthics} onChange={(v) => set("agreeEthics", v)}
                label={ar ? "ألتزم بسرية المرضى وبميثاق أخلاقيات ثيرا، وبإحالة الحالات الطارئة لخطوط الطوارئ." : "I'll keep patient information confidential, follow Thera's code of ethics, and refer emergencies to crisis services."} />
            </>
          )}

          {(touched && currentError) || finishError ? (
            <p role="alert" className="rounded-xl bg-destructive/10 px-3 py-2 text-sm text-destructive">{finishError ?? currentError}</p>
          ) : null}

          <div className="flex items-center justify-between pt-2">
            <button type="button" onClick={() => (step === 0 ? window.history.back() : setStep((s) => Math.max(0, s - 1)))} className="rounded-full border border-border bg-card px-5 py-2.5 text-sm">
              {t.common.back}
            </button>
            {last ? (
              <button type="button" onClick={finish} disabled={finishing} className="inline-flex items-center gap-2 rounded-full bg-ink px-6 py-2.5 text-sm font-semibold text-cream disabled:opacity-50">
                {finishing && <Loader2 className="h-4 w-4 animate-spin" />}
                {role === "therapist" ? (ar ? "إرسال الطلب" : "Submit application") : (ar ? "اعرض المعالجين المناسبين" : "See my matches")}
              </button>
            ) : (
              <button type="button" onClick={next} className="rounded-full bg-ink px-6 py-2.5 text-sm font-semibold text-cream">
                {t.common.continue}
              </button>
            )}
          </div>
        </div>

        {isPatient && (
          <p className="mt-4 flex items-center justify-center gap-2 text-center text-xs text-ink-muted">
            <ShieldCheck className="h-3.5 w-3.5" />
            {ar ? "لا يرى إجاباتك إلا أنت ومعالجك." : "Only you and your therapist can see your answers."}
          </p>
        )}
      </section>

      <style>{`.input{width:100%;border-radius:.75rem;border:1px solid var(--border);background:var(--background);padding:.625rem 1rem;font-size:.875rem;outline:none;transition:box-shadow .15s}.input:focus{box-shadow:0 0 0 3px color-mix(in oklch, var(--foreground) 12%, transparent)}`}</style>
    </SiteShell>
  );
}

// ─── Building blocks ────────────────────────────────────────────────────────

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="block">
      <div className="flex items-baseline justify-between gap-3">
        <span className="text-sm font-medium">{label}</span>
        {hint && <span className="text-xs text-ink-muted">{hint}</span>}
      </div>
      <div className="mt-2">{children}</div>
    </div>
  );
}

function Chips({ options, selected, onToggle, ar }: { options: readonly Opt[]; selected: string[]; onToggle: (id: string) => void; ar: boolean }) {
  return (
    <div className="flex flex-wrap gap-2">
      {options.map((opt) => {
        const active = selected.includes(opt.id);
        return (
          <button key={opt.id} type="button" aria-pressed={active} onClick={() => onToggle(opt.id)}
            className={`inline-flex items-center gap-1.5 rounded-full px-3.5 py-1.5 text-sm transition-colors ${active ? "bg-ink text-cream" : "border border-border bg-background hover:bg-muted"}`}>
            {active && <Check className="h-3.5 w-3.5" />}{ar ? opt.ar : opt.en}
          </button>
        );
      })}
    </div>
  );
}

function Segmented({ options, value, onChange, ar }: { options: readonly Opt[]; value: string; onChange: (v: string) => void; ar: boolean }) {
  return (
    <div role="radiogroup" className="flex flex-wrap gap-2">
      {options.map((opt) => (
        <button key={opt.id || "none"} type="button" role="radio" aria-checked={value === opt.id} onClick={() => onChange(opt.id)}
          className={`rounded-xl px-3.5 py-2 text-sm transition ${value === opt.id ? "bg-ink text-cream" : "border border-border bg-background hover:bg-muted"}`}>
          {ar ? opt.ar : opt.en}
        </button>
      ))}
    </div>
  );
}

function Check2({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-2xl bg-muted/60 px-4 py-3 text-sm">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} className="mt-0.5 h-4 w-4 shrink-0 rounded" />
      <span>{label}</span>
    </label>
  );
}

function Summary({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-3 sm:block">
      <dt className="text-xs text-ink-muted">{k}</dt>
      <dd className="font-medium">{v || "—"}</dd>
    </div>
  );
}

function CrisisCard({ ar, teen }: { ar: boolean; teen: boolean }) {
  const lines = CRISIS_HOTLINES.filter((h) => ["123", "16328", "08008880700", ...(teen ? ["16000"] : [])].includes(h.number));
  return (
    <div role="alert" className="space-y-3 rounded-2xl border border-destructive/30 bg-destructive/5 p-5 text-sm">
      <p className="font-semibold">{ar ? "شكرًا لأنك أخبرتنا. أنت لست وحدك." : "Thank you for telling us. You're not alone."}</p>
      <p className="text-ink-muted">
        {ar
          ? "إن كنت تفكر في إيذاء نفسك الآن، تواصل فورًا مع أحد هذه الأرقام أو مع شخص تثق به. يمكنك متابعة التسجيل وحجز جلسة أيضًا."
          : "If you're thinking about hurting yourself right now, please reach out to one of these lines or someone you trust. You can also finish signing up and book a session."}
      </p>
      <ul className="grid gap-2 sm:grid-cols-2">
        {lines.map((h) => (
          <li key={h.number}>
            <a href={`tel:${h.number}`} className="flex items-center gap-2 rounded-xl bg-card px-3 py-2 hover:bg-muted">
              <Phone className="h-4 w-4 shrink-0" />
              <span className="min-w-0"><span className="block font-mono font-semibold" dir="ltr">{h.number}</span><span className="block truncate text-xs text-ink-muted">{ar ? h.labelAr : h.labelEn}</span></span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}
