import { createFileRoute, Link } from "@tanstack/react-router";
import { SiteShell } from "@/components/site/SiteShell";
import { RouteGuard } from "@/components/site/RouteGuard";
import { useI18n } from "@/i18n/I18nProvider";
import { useAuth, type Role } from "@/lib/auth";
import { streamChat, type ClientMessage } from "@/lib/ai/client";
import { CRISIS_HOTLINES } from "@/lib/ai/prompts";
import { AnimatePresence, motion, useReducedMotion } from "framer-motion";
import {
  Send, ShieldAlert, Mic, RotateCw, Wind, Smile, CalendarCheck, Phone, Square, History, Loader2, AudioLines, Volume2, VolumeX,
} from "lucide-react";
import { db, isFirebaseConfigured } from "@/lib/firebase";
import { collection, getDocs, limit, orderBy, query, where } from "firebase/firestore";
import * as React from "react";
import { toast } from "sonner";

export const Route = createFileRoute("/dashboard/$role/chat")({
  head: () => ({ meta: [{ title: "Thera AI · Chat" }] }),
  component: ChatPage,
});

type ChatMessage = ClientMessage & { id: string; crisis?: boolean; pending?: boolean; failed?: boolean };

function friendlyError(code: string, locale: "en" | "ar"): string {
  const ar = locale === "ar";
  if (code === "rate_limited") return ar ? "أرسلت رسائل كثيرة بسرعة. خذ نفسًا عميقًا وحاول بعد دقيقة." : "That was a lot of messages at once. Take a breath and try again in a minute.";
  if (code === "unauthorized") return ar ? "انتهت جلستك. سجّل الدخول مرة أخرى." : "Your session expired. Please sign in again.";
  return ar ? "تعذّر الوصول إلى ثيرا الآن. حاول مرة أخرى بعد قليل." : "Couldn't reach Thera AI right now. Please try again in a moment.";
}

type PastConversation = { id: string; title: string; updatedAt: number };

function greetingFor(role: Role, locale: "en" | "ar", t: ReturnType<typeof useI18n>["t"]): string {
  const key = (["adult", "parent", "teen", "therapist"].includes(role) ? role : "adult") as Role;
  if (locale === "ar") {
    return ({
      adult: t.ai.greetingAdult,
      parent: t.ai.greetingParent,
      teen: t.ai.greetingTeen,
      therapist: t.ai.greetingTherapist,
      admin: t.ai.greetingAdult,
    } as Record<Role, string>)[key];
  }
  return ({
    adult: t.ai.greetingAdult,
    parent: t.ai.greetingParent,
    teen: t.ai.greetingTeen,
    therapist: t.ai.greetingTherapist,
    admin: t.ai.greetingAdult,
  } as Record<Role, string>)[key];
}

function ChatPage() {
  return (
    <RouteGuard requireAuth requireVerified={false}>
      <Chat />
    </RouteGuard>
  );
}

function Chat() {
  const { role: roleParam } = Route.useParams();
  const { t, locale } = useI18n();
  const { effectiveRole, user } = useAuth();
  const role = ((effectiveRole ?? roleParam) as Role) ?? "adult";
  const [voiceBusy, setVoiceBusy] = React.useState(false);
  const prefersReducedMotion = useReducedMotion();

  const [messages, setMessages] = React.useState<ChatMessage[]>(() => [
    { id: crypto.randomUUID(), role: "assistant", content: greetingFor(role, locale, t) },
  ]);
  const [input, setInput] = React.useState("");
  const [streaming, setStreaming] = React.useState(false);
  const [crisisPanel, setCrisisPanel] = React.useState(false);
  const [conversationId, setConversationId] = React.useState<string | undefined>();
  const scrollerRef = React.useRef<HTMLDivElement>(null);
  const abortRef = React.useRef<AbortController | null>(null);
  const [history, setHistory] = React.useState<PastConversation[]>([]);
  const [historyOpen, setHistoryOpen] = React.useState(false);
  const [loadingConv, setLoadingConv] = React.useState(false);
  const recRef = React.useRef<{ rec: MediaRecorder; stream: MediaStream; timer: number } | null>(null);
  const [recording, setRecording] = React.useState(false);
  const [speakingId, setSpeakingId] = React.useState<string | null>(null);
  // Set after mount so server and client render the same markup (avoids hydration errors).
  const [canSpeak, setCanSpeak] = React.useState(false);
  React.useEffect(() => { setCanSpeak("speechSynthesis" in window); }, []);

  /** Read a reply aloud with the browser's built-in voices (free, offline-capable). */
  function toggleSpeak(m: ChatMessage) {
    const synth = window.speechSynthesis;
    if (speakingId === m.id) { synth.cancel(); setSpeakingId(null); return; }
    synth.cancel();
    const u = new SpeechSynthesisUtterance(m.content);
    const isAr = /[\u0600-\u06FF]/.test(m.content);
    u.lang = isAr ? "ar-EG" : "en-US";
    const v = synth.getVoices().find((x) => x.lang.toLowerCase().startsWith(isAr ? "ar" : "en"));
    if (v) u.voice = v;
    u.rate = 0.98;
    u.onend = () => setSpeakingId((cur) => (cur === m.id ? null : cur));
    u.onerror = () => setSpeakingId((cur) => (cur === m.id ? null : cur));
    setSpeakingId(m.id);
    synth.speak(u);
  }

  const loadHistory = React.useCallback(async () => {
    if (!user || !isFirebaseConfigured || !db) return;
    try {
      const snap = await getDocs(query(
        collection(db, "aiConversations"),
        where("uid", "==", user.uid),
        orderBy("updatedAt", "desc"),
        limit(15),
      ));
      setHistory(snap.docs.map((d) => {
        const data = d.data() as { title?: string; updatedAt?: { toMillis?: () => number } };
        return { id: d.id, title: data.title || "…", updatedAt: data.updatedAt?.toMillis?.() ?? 0 };
      }));
    } catch (err) {
      console.warn("chat history", err);
    }
  }, [user]);

  React.useEffect(() => { void loadHistory(); }, [loadHistory]);

  async function openConversation(id: string) {
    if (!db || streaming) return;
    setLoadingConv(true);
    try {
      const snap = await getDocs(query(collection(db, "aiConversations", id, "messages"), orderBy("createdAt", "asc"), limit(80)));
      const loaded: ChatMessage[] = snap.docs.map((d) => {
        const m = d.data() as { role: "user" | "assistant"; content: string; crisis?: boolean };
        return { id: d.id, role: m.role, content: m.content, crisis: m.crisis };
      });
      setMessages([{ id: crypto.randomUUID(), role: "assistant", content: greetingFor(role, locale, t) }, ...loaded]);
      setConversationId(id);
      setCrisisPanel(loaded.some((m) => m.crisis));
      setHistoryOpen(false);
    } catch (err) {
      console.warn("open conversation", err);
      toast.error(locale === "ar" ? "تعذّر فتح المحادثة." : "Couldn't open that conversation.");
    } finally {
      setLoadingConv(false);
    }
  }

  // Auto-scroll to bottom on new content
  React.useEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: prefersReducedMotion ? "auto" : "smooth" });
  }, [messages, streaming, prefersReducedMotion]);

  // Re-seed greeting when locale changes (and no convo yet)
  React.useEffect(() => {
    setMessages((m) => {
      if (m.length > 1) return m;
      return [{ id: crypto.randomUUID(), role: "assistant", content: greetingFor(role, locale, t) }];
    });
  }, [locale, role, t]);

  async function send(text?: string) {
    const toSend = (text ?? input).trim();
    if (!toSend || streaming) return;
    setInput("");
    const userMsg: ChatMessage = { id: crypto.randomUUID(), role: "user", content: toSend };
    const assistantId = crypto.randomUUID();
    const placeholder: ChatMessage = { id: assistantId, role: "assistant", content: "", pending: true };
    const nextMessages = [...messages, userMsg, placeholder];
    setMessages(nextMessages);
    setStreaming(true);

    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;

    const history: ClientMessage[] = nextMessages
      .filter((m) => !m.pending)
      .map((m) => ({ role: m.role, content: m.content }));

    await streamChat(
      { messages: history, role, locale, conversationId },
      {
        onCrisis: () => setCrisisPanel(true),
        onDelta: (chunk) => {
          setMessages((m) => m.map((x) => x.id === assistantId
            ? { ...x, content: x.content + chunk, pending: false }
            : x));
        },
        onDone: (payload) => {
          setStreaming(false);
          if (payload.conversationId) setConversationId(payload.conversationId);
          if (payload.crisis) {
            setMessages((m) => m.map((x) => x.id === assistantId ? { ...x, crisis: true } : x));
          }
        },
        onError: (err) => {
          setStreaming(false);
          setMessages((m) => m.map((x) => x.id === assistantId
            ? { ...x, content: friendlyError(err.message, locale), pending: false, failed: true }
            : x));
        },
      },
      ac.signal,
    );
    if (abortRef.current === ac) abortRef.current = null;
    void loadHistory();
  }

  function stopStreaming() {
    abortRef.current?.abort();
    abortRef.current = null;
    setStreaming(false);
    setMessages((m) => m.map((x) => (x.pending ? { ...x, pending: false, content: x.content || "…" } : x)));
  }

  function newConversation() {
    setConversationId(undefined);
    setCrisisPanel(false);
    setMessages([{ id: crypto.randomUUID(), role: "assistant", content: greetingFor(role, locale, t) }]);
  }

  const suggestions = React.useMemo(() => {
    const rows: { icon: typeof Wind; label: string; to: string }[] = [];
    if (role === "teen") {
      rows.push({ icon: Wind, label: t.ai.suggestedBreathing, to: `/dashboard/teen/vibe` });
    }
    const bookTo =
      role === "adult" || role === "parent" || role === "teen"
        ? `/dashboard/${role}/find`
        : "/therapists";
    rows.push(
      { icon: Smile, label: t.ai.suggestedMood, to: `/dashboard/${role}/mood` },
      { icon: CalendarCheck, label: t.ai.suggestedBook, to: bookTo },
    );
    return rows;
  }, [t, role]);

  async function transcribe(blob: Blob) {
    if (!user) return;
    setVoiceBusy(true);
    try {
      const fd = new FormData();
      fd.append("audio", blob, blob.type.includes("mp4") ? "clip.m4a" : "clip.webm");
      const token = await user.getIdToken();
      const res = await fetch("/api/ai/transcribe", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: fd,
      });
      const payload = await res.json().catch(() => ({})) as { ok?: boolean; text?: string; error?: string };
      if (!res.ok) {
        toast.error(
          payload.error === "audio_too_short"
            ? (locale === "ar" ? "التسجيل قصير جدًا." : "That recording was too short.")
            : (locale === "ar" ? "تعذّر تحويل الصوت إلى نص." : "Could not transcribe audio."),
        );
        return;
      }
      const line = (payload.text ?? "").trim();
      if (line) {
        setInput((prev) => (prev ? `${prev.trim()} ${line}` : line));
      } else {
        toast.message(locale === "ar" ? "لم نسمع كلامًا واضحًا — جرّب مرة أخرى." : "No clear speech detected — try again.");
      }
    } catch {
      toast.error(locale === "ar" ? "تعذّر تحويل الصوت إلى نص." : "Could not transcribe audio.");
    } finally {
      setVoiceBusy(false);
    }
  }

  function stopRecording() {
    const r = recRef.current;
    if (!r) return;
    window.clearTimeout(r.timer);
    try { r.rec.stop(); } catch { /* already stopped */ }
  }

  async function onVoiceClick() {
    if (recording) { stopRecording(); return; }
    if (voiceBusy || !user) return;
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
      toast.error(locale === "ar" ? "المتصفح لا يدعم التسجيل الصوتي." : "Voice input isn't supported in this browser.");
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      const preferred = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4"].find((t) => MediaRecorder.isTypeSupported?.(t));
      const rec = preferred ? new MediaRecorder(stream, { mimeType: preferred }) : new MediaRecorder(stream);
      const chunks: BlobPart[] = [];
      rec.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
      rec.onstop = () => {
        stream.getTracks().forEach((tr) => tr.stop());
        recRef.current = null;
        setRecording(false);
        void transcribe(new Blob(chunks, { type: rec.mimeType || "audio/webm" }));
      };
      rec.start(250);
      // Safety cap: 45 seconds per clip.
      const timer = window.setTimeout(() => stopRecording(), 45_000);
      recRef.current = { rec, stream, timer };
      setRecording(true);
    } catch {
      toast.error(locale === "ar" ? "تعذّر الوصول للميكروفون." : "Could not access the microphone.");
    }
  }

  React.useEffect(() => () => {
    if (typeof window !== "undefined" && "speechSynthesis" in window) window.speechSynthesis.cancel();
    const r = recRef.current;
    if (r) { window.clearTimeout(r.timer); r.stream.getTracks().forEach((tr) => tr.stop()); }
    abortRef.current?.abort();
  }, []);

  return (
    <SiteShell>
      <section className="mx-auto flex min-h-[calc(100vh-8rem)] max-w-4xl flex-col gap-6 px-5 py-10 md:px-8">
        {/* Header */}
        <header className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
          <div>
            <p className="text-xs font-semibold uppercase tracking-[0.25em] text-ink-muted">
              {role} · Thera AI
            </p>
            <h1 className="mt-1 font-display text-3xl md:text-5xl">
              {locale === "ar" ? "ثيرا AI" : "Thera AI"}
            </h1>
          </div>
          <div className="relative flex flex-wrap gap-2">
            <Link
              to="/dashboard/$role/voice"
              params={{ role }}
              className="inline-flex items-center gap-2 rounded-full bg-ink px-4 py-2 text-xs font-semibold text-cream hover:opacity-90"
            >
              <AudioLines className="h-3.5 w-3.5" /> {locale === "ar" ? "تحدّث صوتيًا" : "Talk by voice"}
            </Link>
            <button
              type="button"
              onClick={() => setHistoryOpen((v) => !v)}
              className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-4 py-2 text-xs font-semibold hover:bg-muted"
              aria-expanded={historyOpen}
            >
              <History className="h-3.5 w-3.5" /> {locale === "ar" ? "المحادثات السابقة" : "Past chats"}
            </button>
            {historyOpen && (
              <div className="absolute end-0 top-11 z-30 w-72 rounded-2xl border border-border bg-card p-2 shadow-soft-lg">
                {loadingConv && <div className="flex justify-center p-3"><Loader2 className="h-4 w-4 animate-spin" /></div>}
                {history.length === 0 ? (
                  <p className="p-3 text-xs text-ink-muted">{locale === "ar" ? "لا توجد محادثات بعد." : "No conversations yet."}</p>
                ) : (
                  <ul className="max-h-80 overflow-y-auto">
                    {history.map((h) => (
                      <li key={h.id}>
                        <button
                          type="button"
                          onClick={() => void openConversation(h.id)}
                          className={`w-full rounded-xl px-3 py-2 text-start text-sm hover:bg-muted ${h.id === conversationId ? "bg-muted font-semibold" : ""}`}
                        >
                          <span className="line-clamp-1">{h.title}</span>
                          {h.updatedAt > 0 && (
                            <span className="text-[11px] text-ink-muted" suppressHydrationWarning>
                              {new Date(h.updatedAt).toLocaleString(locale === "ar" ? "ar-EG" : "en-US", { dateStyle: "medium", timeStyle: "short" })}
                            </span>
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}
            <button
              onClick={newConversation}
              className="inline-flex items-center gap-2 rounded-full border border-border bg-card px-4 py-2 text-xs font-semibold hover:bg-muted"
            >
              <RotateCw className="h-3.5 w-3.5" /> {t.ai.newConversation}
            </button>
          </div>
        </header>

        <div className="flex items-start gap-2 rounded-2xl border border-border/70 bg-blush/40 p-4 text-sm">
          <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <p>{t.ai.disclaimer}</p>
        </div>

        {/* Crisis banner */}
        <AnimatePresence>
          {crisisPanel && (
            <motion.div
              initial={{ opacity: 0, y: -8 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0 }}
              className="relative overflow-hidden rounded-3xl border border-destructive/40 bg-destructive/10 p-6"
            >
              <div aria-hidden className="blob absolute -right-16 -top-10 h-40 w-40 bg-destructive/25" />
              <h2 className="relative font-display text-xl text-destructive">{t.ai.crisisTitle}</h2>
              <p className="relative mt-2 text-sm text-ink">{t.ai.crisisBody}</p>
              <p className="relative mt-3 text-xs font-semibold uppercase tracking-wider text-ink-muted">{t.ai.crisisHotlinesIntro}</p>
              <ul className="relative mt-2 grid gap-2 sm:grid-cols-2">
                {CRISIS_HOTLINES.map((h) => (
                  <li key={h.number}>
                    <a
                      href={`tel:${h.number}`}
                      className="group flex items-center justify-between gap-3 rounded-2xl bg-card px-4 py-3 text-sm font-medium transition-colors hover:bg-muted"
                    >
                      <span className="inline-flex items-center gap-2">
                        <Phone className="h-4 w-4" /> {locale === "ar" ? h.labelAr : h.labelEn}
                      </span>
                      <span className="font-display tabular-nums">{h.number}</span>
                    </a>
                  </li>
                ))}
              </ul>
              <div className="relative mt-4">
                {role === "adult" || role === "parent" || role === "teen" ? (
                  <Link
                    to="/dashboard/$role/find"
                    params={{ role }}
                    className="inline-flex items-center gap-2 rounded-full bg-ink px-5 py-2.5 text-sm font-semibold text-cream"
                  >
                    {t.ai.crisisBookCta}
                  </Link>
                ) : (
                  <Link to="/therapists" className="inline-flex items-center gap-2 rounded-full bg-ink px-5 py-2.5 text-sm font-semibold text-cream">
                    {t.ai.crisisBookCta}
                  </Link>
                )}
              </div>
            </motion.div>
          )}
        </AnimatePresence>

        {/* Messages */}
        <div
          ref={scrollerRef}
          className="flex-1 space-y-4 overflow-y-auto rounded-[2rem] border border-border/60 bg-card p-5 shadow-soft md:p-8"
        >
          {messages.map((m) => (
            <motion.div
              key={m.id}
              initial={prefersReducedMotion ? false : { opacity: 0, y: 8 }}
              animate={{ opacity: 1, y: 0 }}
              className={`flex ${m.role === "user" ? "justify-end" : "justify-start"}`}
            >
              <div
                className={`max-w-[85%] whitespace-pre-wrap rounded-2xl px-4 py-3 text-sm leading-relaxed ${
                  m.role === "user"
                    ? "bg-ink text-cream"
                    : m.crisis
                    ? "bg-destructive/10 text-ink"
                    : "bg-muted text-ink"
                }`}
              >
                {m.content}
                {m.role === "assistant" && canSpeak && !m.pending && !m.failed && m.content.length > 1 && (
                  <button
                    type="button"
                    onClick={() => toggleSpeak(m)}
                    aria-label={speakingId === m.id ? (locale === "ar" ? "إيقاف القراءة" : "Stop reading") : (locale === "ar" ? "استمع للرد" : "Listen")}
                    className="ms-2 inline-grid h-6 w-6 place-items-center rounded-full align-middle text-ink-muted hover:bg-card hover:text-ink"
                  >
                    {speakingId === m.id ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
                  </button>
                )}
                {m.pending && streaming && (
                  <span className="ms-2 inline-flex items-center gap-0.5 align-middle">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-ink-muted" />
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-ink-muted [animation-delay:150ms]" />
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-ink-muted [animation-delay:300ms]" />
                  </span>
                )}
              </div>
            </motion.div>
          ))}
          {streaming && messages[messages.length - 1]?.content === "" && (
            <p className="text-xs text-ink-muted">{t.ai.typing}</p>
          )}
        </div>

        {/* Suggestions */}
        <div className="flex flex-wrap gap-2">
          {suggestions.map(({ icon: Icon, label, to }) => (
            <Link
              key={label}
              to={to}
              className="group inline-flex items-center gap-2 rounded-full border border-border bg-card px-4 py-2 text-xs font-semibold text-ink transition-colors hover:bg-muted"
            >
              <Icon className="h-3.5 w-3.5" /> {label}
            </Link>
          ))}
        </div>

        {/* Composer */}
        <form
          onSubmit={(e) => { e.preventDefault(); void send(); }}
          className="sticky bottom-4 flex items-center gap-2 rounded-full border border-border bg-card/95 p-2 shadow-soft backdrop-blur"
        >
          <button
            type="button"
            aria-label={recording ? (locale === "ar" ? "إيقاف التسجيل" : "Stop recording") : (locale === "ar" ? "إدخال صوتي" : "Voice input")}
            aria-pressed={recording}
            disabled={voiceBusy || streaming}
            className={`grid h-10 w-10 place-items-center rounded-full disabled:opacity-40 ${recording ? "bg-destructive text-white animate-pulse" : "text-ink-muted hover:bg-muted"}`}
            onClick={() => void onVoiceClick()}
          >
            {voiceBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : recording ? <Square className="h-3.5 w-3.5" /> : <Mic className="h-4 w-4" />}
          </button>
          <input
            value={input}
            onChange={(e) => setInput(e.target.value)}
            placeholder={recording
              ? (locale === "ar" ? "جارٍ الاستماع… اضغط المربع للإيقاف" : "Listening… tap the square to stop")
              : (locale === "ar" ? "اكتب كيف تشعر…" : "Type how you're feeling…")}
            maxLength={4000}
            className="flex-1 bg-transparent px-4 text-sm outline-none"
            disabled={streaming}
          />
          {streaming ? (
            <button
              type="button"
              onClick={stopStreaming}
              className="inline-flex h-10 items-center gap-2 rounded-full border border-border px-5 text-sm font-semibold"
            >
              <Square className="h-3.5 w-3.5" />
              <span className="hidden sm:inline">{locale === "ar" ? "إيقاف" : "Stop"}</span>
            </button>
          ) : (
          <button
            type="submit"
            disabled={!input.trim()}
            className="inline-flex h-10 items-center gap-2 rounded-full bg-ink px-5 text-sm font-semibold text-cream disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Send className="h-4 w-4 rtl:rotate-180" />
            <span className="hidden sm:inline">{t.ai.send}</span>
          </button>
          )}
        </form>
      </section>
    </SiteShell>
  );
}
