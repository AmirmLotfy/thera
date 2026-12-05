/**
 * Browser engine for real-time voice conversations with Gemini Live.
 *
 *  mic ──► AudioWorklet (downsample → 16 kHz PCM16) ──► Live session (WebSocket)
 *  Live session ──► 24 kHz PCM16 chunks ──► gapless AudioBufferSource queue ──► speakers
 *
 * The session is opened with a single-use ephemeral token from
 * /api/ai/live-token, which locks the model, voice and Thera's safety
 * instructions — the API key never reaches the browser.
 */
import type { LiveServerMessage, Session } from "@google/genai";

export type LiveState = "idle" | "connecting" | "listening" | "speaking" | "ended" | "error";
export type LiveTurn = { id: string; who: "user" | "assistant"; text: string; interrupted?: boolean };

export type LiveCallbacks = {
  onState: (s: LiveState) => void;
  onTurns: (turns: LiveTurn[]) => void;
  onLevels?: (input: number, output: number) => void;
  /** A finished user utterance (for crisis screening). */
  onUserUtterance?: (text: string) => void;
  onError?: (code: "mic_denied" | "unsupported" | "connect_failed" | "connection_lost") => void;
  /** Google asked the client to wrap up (session limit approaching). */
  onGoAway?: () => void;
};

const INPUT_RATE = 16_000;
const OUTPUT_RATE = 24_000;

const WORKLET = `
class TheraCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = Math.max(1, sampleRate / ${INPUT_RATE});
    this.pos = 0; this.sum = 0; this.cnt = 0; this.sq = 0;
    this.out = new Int16Array(${INPUT_RATE / 10}); // 100 ms
    this.n = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.sum += ch[i]; this.cnt++; this.pos++;
      if (this.pos >= this.ratio) {
        this.pos -= this.ratio;
        const v = Math.max(-1, Math.min(1, this.sum / this.cnt));
        this.sum = 0; this.cnt = 0;
        this.sq += v * v;
        this.out[this.n++] = v < 0 ? v * 0x8000 : v * 0x7fff;
        if (this.n === this.out.length) {
          const level = Math.sqrt(this.sq / this.n);
          this.port.postMessage({ pcm: this.out.buffer.slice(0), level });
          this.n = 0; this.sq = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("thera-capture", TheraCapture);
`;

function toBase64(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(s);
}

function pcm16ToFloat(b64: string): Float32Array<ArrayBuffer> {
  const bin = atob(b64);
  const n = bin.length >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const lo = bin.charCodeAt(i * 2);
    const hi = bin.charCodeAt(i * 2 + 1);
    let v = (hi << 8) | lo;
    if (v >= 0x8000) v -= 0x10000;
    out[i] = v / 0x8000;
  }
  return out;
}

export function liveVoiceSupported(): boolean {
  return typeof window !== "undefined"
    && !!navigator.mediaDevices?.getUserMedia
    && typeof AudioContext !== "undefined"
    && typeof AudioWorkletNode !== "undefined"
    && typeof WebSocket !== "undefined";
}

export class LiveVoice {
  private cb: LiveCallbacks;
  private ctx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private worklet: AudioWorkletNode | null = null;
  private analyser: AnalyserNode | null = null;
  private outGain: GainNode | null = null;
  private session: Session | null = null;
  private sources = new Set<AudioBufferSourceNode>();
  private nextAt = 0;
  private generating = false;
  private dropUntilTurnEnd = false;
  private stopping = false;
  private muted = false;
  private bargeIn = false;
  private inLevel = 0;
  private levelTimer: number | null = null;
  private state: LiveState = "idle";
  private turns: LiveTurn[] = [];
  private userIdx: number | null = null;
  private asstIdx: number | null = null;
  private streamEndSent = false;

  constructor(cb: LiveCallbacks) {
    this.cb = cb;
  }

  /**
   * Must be called from a user gesture (click) so the AudioContext may start.
   * `getToken` runs after the audio graph is created.
   */
  async start(opts: {
    getToken: () => Promise<{ token: string; model: string }>;
    bargeIn: boolean;
    greeting: string;
  }): Promise<void> {
    if (!liveVoiceSupported()) {
      this.fail("unsupported");
      return;
    }
    this.bargeIn = opts.bargeIn;
    this.setState("connecting");

    // Create + resume synchronously inside the gesture.
    const ctx = new AudioContext();
    this.ctx = ctx;
    void ctx.resume();

    try {
      this.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
      });
    } catch {
      this.fail("mic_denied");
      return;
    }

    try {
      const url = URL.createObjectURL(new Blob([WORKLET], { type: "application/javascript" }));
      await ctx.audioWorklet.addModule(url);
      URL.revokeObjectURL(url);
    } catch {
      this.fail("unsupported");
      return;
    }

    // Output chain: sources → gain → analyser → speakers
    this.outGain = ctx.createGain();
    this.analyser = ctx.createAnalyser();
    this.analyser.fftSize = 512;
    this.outGain.connect(this.analyser);
    this.analyser.connect(ctx.destination);

    // Input chain: mic → worklet → (silent) → destination so it keeps processing
    const mic = ctx.createMediaStreamSource(this.stream);
    this.worklet = new AudioWorkletNode(ctx, "thera-capture");
    const sink = ctx.createGain();
    sink.gain.value = 0;
    mic.connect(this.worklet);
    this.worklet.connect(sink);
    sink.connect(ctx.destination);
    this.worklet.port.onmessage = (e: MessageEvent<{ pcm: ArrayBuffer; level: number }>) => this.onMicChunk(e.data);

    let token: { token: string; model: string };
    try {
      token = await opts.getToken();
    } catch (err) {
      this.fail("connect_failed");
      throw err;
    }
    if (this.stopping) return;

    try {
      const { GoogleGenAI, Modality } = await import("@google/genai");
      const ai = new GoogleGenAI({ apiKey: token.token, httpOptions: { apiVersion: "v1beta" } });
      let ready!: () => void;
      const setup = new Promise<void>((r) => { ready = r; });
      this.session = await ai.live.connect({
        model: token.model,
        // Locked server-side in the token; repeated here only as the required shape.
        config: { responseModalities: [Modality.AUDIO] },
        callbacks: {
          onopen: () => undefined,
          onmessage: (m: LiveServerMessage) => {
            if (m.setupComplete) ready();
            this.onServerMessage(m);
          },
          onerror: () => { if (!this.stopping) this.fail("connection_lost"); },
          onclose: () => {
            if (!this.stopping && this.state !== "error") this.fail("connection_lost");
          },
        },
      });
      await Promise.race([setup, new Promise((r) => setTimeout(r, 4000))]);
    } catch {
      this.fail("connect_failed");
      return;
    }
    if (this.stopping) return;

    this.setState("listening");
    this.levelTimer = window.setInterval(() => this.cb.onLevels?.(this.inLevel, this.outLevel()), 60);
    // Let Thera open the conversation.
    this.session?.sendClientContent({ turns: [{ role: "user", parts: [{ text: opts.greeting }] }], turnComplete: true });
  }

  setMuted(m: boolean) {
    this.muted = m;
    if (m) this.endStream();
  }

  setBargeIn(b: boolean) {
    this.bargeIn = b;
  }

  /** Stop Thera mid-sentence so the user can speak. */
  interrupt() {
    if (!this.generating && this.sources.size === 0) return;
    this.flushPlayback();
    this.dropUntilTurnEnd = this.generating;
    this.generating = false;
    this.markInterrupted();
    this.setState("listening");
  }

  async stop() {
    if (this.stopping) return;
    this.stopping = true;
    if (this.levelTimer) window.clearInterval(this.levelTimer);
    try { this.session?.close(); } catch { /* already closed */ }
    this.session = null;
    this.flushPlayback();
    this.stream?.getTracks().forEach((t) => t.stop());
    this.worklet?.port.close();
    try { await this.ctx?.close(); } catch { /* ignore */ }
    this.ctx = null;
    this.closeExchange();
    if (this.state !== "error") this.setState("ended");
  }

  get transcript(): LiveTurn[] {
    return this.turns;
  }

  // ---------------------------------------------------------------------------

  private setState(s: LiveState) {
    if (this.state === s) return;
    this.state = s;
    this.cb.onState(s);
  }

  private fail(code: Parameters<NonNullable<LiveCallbacks["onError"]>>[0]) {
    this.cb.onError?.(code);
    this.setState("error");
    void this.stop();
  }

  private get modelBusy() {
    return this.generating || this.sources.size > 0;
  }

  private onMicChunk({ pcm, level }: { pcm: ArrayBuffer; level: number }) {
    this.inLevel = this.muted ? 0 : level;
    if (!this.session || this.stopping || this.muted) return;
    // Half-duplex unless the user enabled talk-over: don't let Thera hear
    // herself through laptop speakers.
    if (this.modelBusy && !this.bargeIn) {
      this.endStream();
      return;
    }
    this.streamEndSent = false;
    this.session.sendRealtimeInput({ audio: { data: toBase64(pcm), mimeType: `audio/pcm;rate=${INPUT_RATE}` } });
  }

  private endStream() {
    if (this.streamEndSent || !this.session) return;
    this.streamEndSent = true;
    try { this.session.sendRealtimeInput({ audioStreamEnd: true }); } catch { /* ignore */ }
  }

  private onServerMessage(m: LiveServerMessage) {
    if (m.goAway) this.cb.onGoAway?.();
    const sc = m.serverContent;
    if (!sc) return;

    if (sc.interrupted) {
      // User started talking over Thera (talk-over mode).
      this.flushPlayback();
      this.generating = false;
      this.dropUntilTurnEnd = false;
      this.markInterrupted();
      this.closeExchange();
      this.setState("listening");
      return;
    }

    if (sc.inputTranscription?.text) this.appendTurn("user", sc.inputTranscription.text);

    if (!this.dropUntilTurnEnd) {
      if (sc.outputTranscription?.text) this.appendTurn("assistant", sc.outputTranscription.text);
      for (const p of sc.modelTurn?.parts ?? []) {
        const data = p.inlineData?.data;
        if (data && p.inlineData?.mimeType?.startsWith("audio/")) {
          this.generating = true;
          this.play(data);
        }
      }
    }

    if (sc.turnComplete) {
      this.generating = false;
      this.dropUntilTurnEnd = false;
      this.closeExchange();
      if (this.sources.size === 0) this.setState("listening");
    }
  }

  private play(b64: string) {
    const ctx = this.ctx;
    if (!ctx || !this.outGain) return;
    const samples = pcm16ToFloat(b64);
    if (!samples.length) return;
    const buf = ctx.createBuffer(1, samples.length, OUTPUT_RATE);
    buf.copyToChannel(samples, 0);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.outGain);
    const at = Math.max(ctx.currentTime + 0.04, this.nextAt);
    src.start(at);
    this.nextAt = at + buf.duration;
    this.sources.add(src);
    this.setState("speaking");
    src.onended = () => {
      this.sources.delete(src);
      if (this.sources.size === 0 && !this.generating && !this.stopping) this.setState("listening");
    };
  }

  private flushPlayback() {
    for (const s of this.sources) {
      try { s.onended = null; s.stop(); } catch { /* ignore */ }
    }
    this.sources.clear();
    this.nextAt = 0;
  }

  private outLevel(): number {
    if (!this.analyser || this.sources.size === 0) return 0;
    const data = new Uint8Array(this.analyser.fftSize);
    this.analyser.getByteTimeDomainData(data);
    let sq = 0;
    for (const v of data) { const x = (v - 128) / 128; sq += x * x; }
    return Math.sqrt(sq / data.length);
  }

  private appendTurn(who: "user" | "assistant", text: string) {
    const key = who === "user" ? "userIdx" : "asstIdx";
    let idx = this[key];
    if (idx === null) {
      this.turns = [...this.turns, { id: crypto.randomUUID(), who, text: "" }];
      idx = this.turns.length - 1;
      this[key] = idx;
    }
    const turn = this.turns[idx];
    this.turns = this.turns.map((t, i) => (i === idx ? { ...turn, text: turn.text + text } : t));
    this.cb.onTurns(this.turns);
  }

  private markInterrupted() {
    if (this.asstIdx === null) return;
    const idx = this.asstIdx;
    this.turns = this.turns.map((t, i) => (i === idx ? { ...t, interrupted: true } : t));
    this.cb.onTurns(this.turns);
  }

  private closeExchange() {
    if (this.userIdx !== null) {
      const text = this.turns[this.userIdx]?.text.trim();
      if (text) this.cb.onUserUtterance?.(text);
    }
    this.userIdx = null;
    this.asstIdx = null;
  }
}
