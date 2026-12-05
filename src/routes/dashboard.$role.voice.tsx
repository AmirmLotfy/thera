import { createFileRoute, Link } from "@tanstack/react-router";
import { SiteShell } from "@/components/site/SiteShell";
import { RouteGuard } from "@/components/site/RouteGuard";
import { useI18n } from "@/i18n/I18nProvider";
import { useAuth, type Role } from "@/lib/auth";
import { CRISIS_HOTLINES, affectHeuristicCheck, fastCrisisCheck } from "@/lib/ai/prompts";
import { LIVE_VOICES, type LiveVoiceId } from "@/lib/ai/live-voices";
import { LiveVoice, liveVoiceSupported, type LiveState, type LiveTurn } from "@/lib/ai/live-voice";
import { db, isFirebaseConfigured } from "@/lib/firebase";
import { collection, doc, serverTimestamp, setDoc, writeBatch } from "firebase/firestore";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import {
  AudioLines, Hand, Headphones, Loader2, MessageSquare, Mic, MicOff, Phone, PhoneOff, ShieldAlert, Sparkles,
} from "lucide-react";
import * as React from "react";
import { toast } from "sonner";

export const Route = createFileRoute("/dashboard/$role/voice")({
  head: () => ({ meta: [{ title: "Thera AI · Voice" }] }),
  component: VoicePage,
});

function VoicePage() {
  return (
    <RouteGuard requireAuth requireVerified={false}>
      <VoiceChat />
    </RouteGuard>
  );
}

const fmt = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`;

function VoiceChat() {
  const { role: roleParam } = Route.useParams();
  const { locale } = useI18n();
  const ar = locale === "ar";
  const { user, effectiveRole } = useAuth();
  const role = ((effectiveRole ?? roleParam) as Role) ?? "adult";
  const reduceMotion = useReducedMotion();

  const [voice, setVoice] = React.useState<LiveVoiceId>("Kore");
  const [talkOver, setTalkOver] = React.useState(false);
  const [state, setState] = React.useState<LiveState>("idle");
  const [turns, setTurns] = React.useState<LiveTurn[]>([]);
  const [muted, setMuted] = React.useState(false);
  const [crisis, setCrisis] = React.useState(false);
  const [elapsed, setElapsed] = React.useState(0);
  const [maxSeconds, setMaxSeconds] = React.useState(600);
  const [saved, setSaved] = React.useState<string | null>(null);
  const [supported, setSupported] = React.useState(true);
  const levelsRef = React.useRef({ input: 0, output: 0 });
  const [levels, setLevels] = React.useState({ input: 0, output: 0 });
  const engineRef = React.useRef<LiveVoice | null>(null);
  const startedAtRef = React.useRef<number | null>(null);
  const warnedRef = React.useRef(false);
  const captionsRef = React.useRef<HTMLDivElement>(null);
  const crisisRef = React.useRef(false);

  React.useEffect(() => { setSupported(liveVoiceSupported()); }, []);
  React.useEffect(() => () => { void engineRef.current?.stop(); }, []);

  // Smooth level updates at animation rate without re-rendering on every chunk.
  React.useEffect(() => {
    if (state !== "listening" && state !== "speaking") return;
    let raf = 0;
    const loop = () => { setLevels({ ...levelsRef.current }); raf = requestAnimationFrame(loop); };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
  }, [state]);

  // Call timer + hard limit.
  React.useEffect(() => {
    if (state !== "listening" && state !== "speaking") return;
    if (startedAtRef.current === null) startedAtRef.current = Date.now();
    const id = window.setInterval(() => {
      const s = (Date.now() - (startedAtRef.current ?? Date.now())) / 1000;
      setElapsed(s);
      if (!warnedRef.current && s >= maxSeconds - 60) {
        warnedRef.current = true;
        toast.message(ar ? "تبقّت دقيقة واحدة في هذه المكالمة." : "One minute left in this call.");
      }
      if (s >= maxSeconds) void end();
    }, 500);
    return () => window.clearInterval(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [state, maxSeconds]);

  React.useEffect(() => {
    captionsRef.current?.scrollTo({ top: captionsRef.current.scrollHeight, behavior: reduceMotion ? "auto" : "smooth" });
  }, [turns, reduceMotion]);

  async function screen(text: string) {
    if (crisisRef.current) return;
    if (fastCrisisCheck(text)) { crisisRef.current = true; setCrisis(true); return; }
    if (!affectHeuristicCheck(text)) return;
    try {
      const res = await fetch("/api/ai/crisis-check", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ text, locale }),
      });
      const data = (await res.json()) as { crisis?: boolean; confidence?: number };
      if (data.crisis && (data.confidence ?? 0) >= 0.7) { crisisRef.current = true; setCrisis(true); }
    } catch { /* screening is best-effort; the model also has crisis instructions */ }
  }

  async function getToken() {
    if (!user) throw new Error("unauthorized");
    const idToken = await user.getIdToken();
    const res = await fetch("/api/ai/live-token", {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${idToken}` },
      body: JSON.stringify({ locale, voice }),
    });
    const data = (await res.json().catch(() => ({}))) as { ok?: boolean; token?: string; model?: string; maxSeconds?: number; error?: string };
    if (!res.ok || !data.token || !data.model) {
      const msg = data.error === "rate_limited"
        ? (ar ? "بدأت مكالمات كثيرة. حاول بعد بضع دقائق." : "Too many calls started. Try again in a few minutes.")
        : data.error === "no_api_key"
          ? (ar ? "المحادثة الصوتية غير مفعّلة على الخادم." : "Voice chat isn't enabled on the server.")
          : (ar ? "تعذّر بدء المكالمة." : "Couldn't start the call.");
      toast.error(msg);
      throw new Error(data.error ?? "token_failed");
    }
    if (data.maxSeconds) setMaxSeconds(data.maxSeconds);
    return { token: data.token, model: data.model };
  }

  async function start() {
    if (engineRef.current && state !== "ended" && state !== "error") return;
    setTurns([]); setSaved(null); setElapsed(0); setMuted(false);
    setCrisis(false); crisisRef.current = false;
    startedAtRef.current = null; warnedRef.current = false;
    const engine = new LiveVoice({
      onState: setState,
      onTurns: setTurns,
      onLevels: (input, output) => { levelsRef.current = { input, output }; },
      onUserUtterance: (text) => { void screen(text); },
      onGoAway: () => toast.message(ar ? "ستنتهي المكالمة قريبًا." : "The call will end shortly."),
      onError: (code) => {
        const msg = {
          mic_denied: ar ? "اسمح بالوصول إلى الميكروفون لبدء المحادثة الصوتية." : "Allow microphone access to start a voice chat.",
          unsupported: ar ? "هذا المتصفح لا يدعم المحادثة الصوتية المباشرة." : "This browser doesn't support live voice chat.",
          connect_failed: ar ? "تعذّر الاتصال. حاول مرة أخرى." : "Couldn't connect. Please try again.",
          connection_lost: ar ? "انقطع الاتصال." : "The connection dropped.",
        }[code];
        toast.error(msg);
      },
    });
    engineRef.current = engine;
    engine.start({
      getToken,
      bargeIn: talkOver,
      greeting: ar
        ? "(انضم المستخدم للتو إلى المكالمة الصوتية. رحّب به بإيجاز ودفء بالعربية واسأله كيف يشعر اليوم.)"
        : "(The user just joined the voice call. Greet them briefly and warmly in English and ask how they're feeling today.)",
    }).catch(() => undefined);
  }

  async function end() {
    const engine = engineRef.current;
    if (!engine) return;
    await engine.stop();
    await saveTranscript(engine.transcript);
  }

  async function saveTranscript(all: LiveTurn[]) {
    const lines = all.filter((t) => t.text.trim());
    if (!user || !db || !isFirebaseConfigured || !lines.some((t) => t.who === "user")) return;
    try {
      const firstUser = lines.find((t) => t.who === "user")?.text.trim() ?? "";
      const convRef = doc(collection(db, "aiConversations"));
      await setDoc(convRef, {
        uid: user.uid,
        role,
        mode: "voice",
        title: `🎙 ${firstUser.slice(0, 72) || (ar ? "محادثة صوتية" : "Voice chat")}`,
        lastMessage: lines[lines.length - 1].text.slice(0, 240),
        messageCount: lines.length,
        crisis: crisisRef.current,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
      const batch = writeBatch(db);
      const base = Date.now();
      lines.forEach((t, i) => {
        batch.set(doc(collection(db!, "aiConversations", convRef.id, "messages")), {
          uid: user.uid,
          role: t.who,
          content: t.text.trim(),
          mode: "voice",
          createdAt: new Date(base + i),
        });
      });
      await batch.commit();
      setSaved(convRef.id);
    } catch (err) {
      console.warn("voice transcript save", err);
    }
  }

  function toggleMute() {
    const next = !muted;
    setMuted(next);
    engineRef.current?.setMuted(next);
  }

  function toggleTalkOver() {
    const next = !talkOver;
    setTalkOver(next);
    engineRef.current?.setBargeIn(next);
  }

  const live = state === "listening" || state === "speaking";
  const level = state === "speaking" ? levels.output : levels.input;
  const scale = 1 + Math.min(0.35, level * (state === "speaking" ? 2.2 : 4));
  const statusText = {
    idle: ar ? "جاهز عندما تكون جاهزًا" : "Ready when you are",
    connecting: ar ? "جارٍ الاتصال…" : "Connecting…",
    listening: muted ? (ar ? "الميكروفون مكتوم" : "Microphone muted") : (ar ? "ثيرا تستمع…" : "Thera is listening…"),
    speaking: ar ? "ثيرا تتحدث" : "Thera is speaking",
    ended: ar ? "انتهت المكالمة" : "Call ended",
    error: ar ? "حدث خطأ" : "Something went wrong",
  }[state];

  return (
    <SiteShell>
      <section className="mx-auto flex min-h-[calc(100vh-8rem)] max-w-3xl flex-col gap-6 px-5 py-10 md:px-8">
        <header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="inline-flex items-center gap-2 text-xs font-semibold uppercase tracking-[0.25em] text-ink-muted">
              <Sparkles className="h-3.5 w-3.5" /> Gemini Live
            </p>
            <h1 className="mt-1 font-display text-3xl md:text-5xl">{ar ? "تحدّث مع ثيرا" : "Talk with Thera"}</h1>
            <p className="mt-2 max-w-xl text-sm text-ink-muted">
              {ar
                ? "محادثة صوتية طبيعية بالعربية أو الإنجليزية. تحدّث كما تتحدث مع صديق — ثيرا تسمعك وترد فورًا."
                : "A natural voice conversation in Arabic or English. Speak like you would to a friend — Thera listens and answers in real time."}
            </p>
          </div>
          <Link
            to="/dashboard/$role/chat"
            params={{ role }}
            className="inline-flex items-center gap-2 self-start rounded-full border border-border bg-card px-4 py-2 text-xs font-semibold hover:bg-muted sm:self-auto"
          >
            <MessageSquare className="h-3.5 w-3.5" /> {ar ? "المحادثة الكتابية" : "Text chat"}
          </Link>
        </header>

        <div className="flex items-start gap-2 rounded-2xl border border-border/70 bg-blush/40 p-4 text-sm">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <p>
            {ar
              ? "ثيرا رفيق ذكاء اصطناعي وليست معالجًا مرخّصًا. في حالة الطوارئ اتصل بـ ١٢٣ أو بخط الصحة النفسية ١٦٣٢٨."
              : "Thera is an AI companion, not a licensed therapist. In an emergency call 123, or the mental health line 16328."}
          </p>
        </div>

        <AnimatePresence>
          {crisis && (
            <motion.div
              initial={{ opacity: 0, y: -8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
              className="rounded-3xl border border-destructive/40 bg-destructive/10 p-6"
              role="alert"
            >
              <h2 className="font-display text-xl text-destructive">
                {ar ? "سلامتك تهمّنا الآن" : "Your safety matters right now"}
              </h2>
              <p className="mt-2 text-sm">
                {ar
                  ? "إذا كنت تفكر في إيذاء نفسك، اتصل الآن بأحد هذه الأرقام أو تحدّث مع شخص تثق به."
                  : "If you're thinking about hurting yourself, please call one of these numbers now or reach someone you trust."}
              </p>
              <ul className="mt-3 grid gap-2 sm:grid-cols-2">
                {CRISIS_HOTLINES.slice(0, 4).map((h) => (
                  <li key={h.number}>
                    <a href={`tel:${h.number}`} className="flex items-center justify-between gap-3 rounded-2xl bg-card px-4 py-3 text-sm font-medium hover:bg-muted">
                      <span className="inline-flex items-center gap-2"><Phone className="h-4 w-4" /> {ar ? h.labelAr : h.labelEn}</span>
                      <span className="font-display tabular-nums">{h.number}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Stage */}
        <div className="relative overflow-hidden rounded-[2rem] border border-border/60 bg-card p-6 shadow-soft md:p-10">
          <div className="flex flex-col items-center gap-6">
            <div className="relative grid h-48 w-48 place-items-center" aria-hidden>
              <motion.div
                className={`absolute inset-0 rounded-full blur-2xl ${state === "speaking" ? "bg-lavender/60" : "bg-blush/60"}`}
                animate={{ scale: live ? scale * 1.05 : 1, opacity: live ? 0.9 : 0.5 }}
                transition={{ type: "spring", stiffness: 120, damping: 18 }}
              />
              <motion.div
                className={`relative grid h-36 w-36 place-items-center rounded-full ${state === "speaking" ? "bg-ink text-cream" : "bg-muted text-ink"}`}
                animate={{ scale: live && !reduceMotion ? scale : 1 }}
                transition={{ type: "spring", stiffness: 260, damping: 20 }}
              >
                {state === "connecting" ? <Loader2 className="h-10 w-10 animate-spin" />
                  : state === "speaking" ? <AudioLines className="h-10 w-10" />
                  : muted ? <MicOff className="h-10 w-10" />
                  : <Mic className="h-10 w-10" />}
              </motion.div>
            </div>

            <div className="text-center" aria-live="polite">
              <p className="font-display text-xl">{statusText}</p>
              {(live || state === "ended") && (
                <p className="mt-1 text-xs tabular-nums text-ink-muted">{fmt(elapsed)} / {fmt(maxSeconds)}</p>
              )}
            </div>

            {!supported && (
              <p className="rounded-2xl bg-muted px-4 py-3 text-center text-sm">
                {ar ? "هذا المتصفح لا يدعم المحادثة الصوتية. جرّب Chrome أو Edge أو Safari الحديث." : "This browser can't run live voice. Try a recent Chrome, Edge or Safari."}
              </p>
            )}

            {/* Pre-call options */}
            {!live && state !== "connecting" && (
              <div className="w-full space-y-4">
                <fieldset>
                  <legend className="mb-2 text-center text-xs font-semibold uppercase tracking-wider text-ink-muted">
                    {ar ? "اختر الصوت" : "Choose a voice"}
                  </legend>
                  <div className="flex flex-wrap justify-center gap-2">
                    {LIVE_VOICES.map((v) => (
                      <button
                        key={v.id}
                        type="button"
                        onClick={() => setVoice(v.id)}
                        aria-pressed={voice === v.id}
                        className={`rounded-full border px-4 py-2 text-xs font-semibold transition-colors ${voice === v.id ? "border-ink bg-ink text-cream" : "border-border bg-card hover:bg-muted"}`}
                      >
                        {ar ? v.ar : v.en}
                      </button>
                    ))}
                  </div>
                </fieldset>
                <label className="mx-auto flex max-w-md cursor-pointer items-start gap-3 rounded-2xl border border-border p-3 text-sm">
                  <input type="checkbox" checked={talkOver} onChange={toggleTalkOver} className="mt-1 h-4 w-4 accent-current" />
                  <span>
                    <span className="inline-flex items-center gap-1.5 font-semibold"><Headphones className="h-4 w-4" /> {ar ? "أستخدم سماعات" : "I'm wearing headphones"}</span>
                    <span className="block text-xs text-ink-muted">
                      {ar
                        ? "يتيح لك المقاطعة بالكلام أثناء حديث ثيرا. بدون سماعات، استخدم زر «مقاطعة»."
                        : "Lets you talk over Thera to interrupt. Without headphones, use the Interrupt button instead."}
                    </span>
                  </span>
                </label>
                <div className="flex flex-col items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void start()}
                    disabled={!supported}
                    className="inline-flex h-14 items-center gap-2 rounded-full bg-ink px-8 text-base font-semibold text-cream shadow-soft transition-transform hover:scale-[1.02] disabled:opacity-50"
                  >
                    <Phone className="h-5 w-5" /> {state === "ended" || state === "error" ? (ar ? "ابدأ مكالمة جديدة" : "Start a new call") : (ar ? "ابدأ المحادثة الصوتية" : "Start voice chat")}
                  </button>
                  <p className="text-xs text-ink-muted">{ar ? "حتى ١٠ دقائق لكل مكالمة." : "Up to 10 minutes per call."}</p>
                </div>
              </div>
            )}

            {/* In-call controls */}
            {(live || state === "connecting") && (
              <div className="flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={toggleMute}
                  disabled={!live}
                  aria-pressed={muted}
                  className={`inline-flex h-12 items-center gap-2 rounded-full border px-5 text-sm font-semibold disabled:opacity-40 ${muted ? "border-destructive bg-destructive/10 text-destructive" : "border-border bg-card hover:bg-muted"}`}
                >
                  {muted ? <MicOff className="h-4 w-4" /> : <Mic className="h-4 w-4" />}
                  {muted ? (ar ? "إلغاء الكتم" : "Unmute") : (ar ? "كتم" : "Mute")}
                </button>
                {state === "speaking" && (
                  <button
                    type="button"
                    onClick={() => engineRef.current?.interrupt()}
                    className="inline-flex h-12 items-center gap-2 rounded-full border border-border bg-card px-5 text-sm font-semibold hover:bg-muted"
                  >
                    <Hand className="h-4 w-4" /> {ar ? "مقاطعة" : "Interrupt"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => void end()}
                  className="inline-flex h-12 items-center gap-2 rounded-full bg-destructive px-6 text-sm font-semibold text-white"
                >
                  <PhoneOff className="h-4 w-4" /> {ar ? "إنهاء" : "End call"}
                </button>
              </div>
            )}

            {saved && (
              <p className="text-center text-xs text-ink-muted">
                {ar ? "حُفظ نص المكالمة في محادثاتك السابقة." : "The transcript was saved to your past chats."}{" "}
                <Link to="/dashboard/$role/chat" params={{ role }} className="font-semibold underline">
                  {ar ? "افتح المحادثات" : "Open chats"}
                </Link>
              </p>
            )}
          </div>
        </div>

        {/* Live captions */}
        {turns.length > 0 && (
          <div>
            <h2 className="mb-2 text-xs font-semibold uppercase tracking-wider text-ink-muted">{ar ? "النص المباشر" : "Live captions"}</h2>
            <div ref={captionsRef} className="max-h-80 space-y-3 overflow-y-auto rounded-[1.5rem] border border-border/60 bg-card p-5">
              {turns.filter((t) => t.text.trim()).map((t) => (
                <div key={t.id} className={`flex ${t.who === "user" ? "justify-end" : "justify-start"}`}>
                  <p className={`max-w-[85%] rounded-2xl px-4 py-2.5 text-sm leading-relaxed ${t.who === "user" ? "bg-ink text-cream" : "bg-muted text-ink"}`} dir="auto">
                    {t.text.trim()}{t.interrupted ? " …" : ""}
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}
      </section>
    </SiteShell>
  );
}
