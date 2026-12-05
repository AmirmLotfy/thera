/// <reference types="node" />
import {
  GoogleGenAI,
  ThinkingLevel,
  createPartFromBase64,
  createUserContent,
} from "@google/genai";
import type { Content, Schema, SafetySetting, GenerateContentConfig } from "@google/genai";
import {
  GEMINI_API_VERSION,
  GEMINI_FALLBACK_MODELS,
  GEMINI_FAST_MODEL,
  GEMINI_MODEL,
} from "./config";
import { SAFETY_CHAT } from "./safety";

/**
 * Placeholder values that should be treated as "no key" — avoids crashing
 * the handler when the env slot is reserved but an operator hasn't pasted
 * a real Google AI Studio key yet.
 */
function isPlaceholderKey(key: string): boolean {
  if (!key) return true;
  const trimmed = key.trim();
  if (trimmed.length < 16) return true;
  return /replace|your|example|xxxxxx|placeholder|todo/i.test(trimmed);
}

function apiKey(): string | null {
  const k = (process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || "").trim();
  return k && !isPlaceholderKey(k) ? k : null;
}

export function hasGenAIKey(): boolean {
  return apiKey() !== null;
}

let _ai: GoogleGenAI | null = null;
export function getGenAI() {
  if (_ai) return _ai;
  const key = apiKey();
  if (!key) return null;
  _ai = new GoogleGenAI({ apiKey: key, apiVersion: GEMINI_API_VERSION });
  return _ai;
}

export type AIMessageInput = { role: "user" | "assistant"; content: string };

/** How much the model may "think" before answering. */
export type Thinking = "minimal" | "low" | "medium" | "high";

/**
 * Not every model offers every level: Gemini 4 Hydrogen/Neon/Carbon and
 * 3.8 Flash have no "minimal" (their floor is "low").
 */
function levelFor(model: string, thinking: Thinking): Thinking {
  if (thinking === "minimal" && /gemini-4-|gemini-3\.8/.test(model)) return "low";
  return thinking;
}

const THINKING: Record<Thinking, ThinkingLevel> = {
  minimal: ThinkingLevel.MINIMAL,
  low: ThinkingLevel.LOW,
  medium: ThinkingLevel.MEDIUM,
  high: ThinkingLevel.HIGH,
};

export function toContents(messages: AIMessageInput[]): Content[] {
  return messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isTransient(err: unknown): boolean {
  return /\b(429|500|502|503|504)\b|quota|rate.?limit|overloaded|unavailable|deadline/i.test(errText(err));
}

/** Model retired, unknown, or rejects this request shape → try the next model. */
function isModelProblem(err: unknown): boolean {
  return /\b(400|404)\b|not found|is not supported|INVALID_ARGUMENT|unknown model/i.test(errText(err));
}

async function sleep(ms: number) {
  await new Promise((r) => setTimeout(r, ms));
}

/**
 * Run `fn(model)` against the preferred model, retrying transient failures
 * with backoff, then walking the fallback list if the model itself is the
 * problem (retired / renamed / incompatible config).
 */
async function withModels<T>(
  preferred: string,
  fn: (model: string, thinkingOk: boolean) => Promise<T>,
): Promise<T> {
  const chain = [preferred, ...GEMINI_FALLBACK_MODELS.filter((m) => m !== preferred)];
  let lastErr: unknown;
  for (const model of chain) {
    // Old 2.x models don't understand thinkingLevel — drop it for them.
    const thinkingOk = !/gemini-(1\.|2\.)/.test(model);
    const backoff = [300, 900];
    for (let attempt = 0; attempt <= backoff.length; attempt++) {
      try {
        return await fn(model, thinkingOk);
      } catch (err) {
        lastErr = err;
        if (isTransient(err) && attempt < backoff.length) {
          await sleep(backoff[attempt]);
          continue;
        }
        break;
      }
    }
    if (!isModelProblem(lastErr) && !isTransient(lastErr)) break;
    console.warn(`[genai] ${model} failed, trying fallback:`, errText(lastErr).slice(0, 200));
  }
  throw lastErr;
}

function baseConfig(params: {
  model: string;
  systemInstruction?: string;
  safetySettings?: SafetySetting[];
  maxOutputTokens?: number;
  thinking?: Thinking;
  thinkingOk: boolean;
  signal?: AbortSignal;
}): GenerateContentConfig {
  return {
    ...(params.systemInstruction ? { systemInstruction: params.systemInstruction } : {}),
    ...(params.safetySettings ? { safetySettings: params.safetySettings } : {}),
    ...(params.maxOutputTokens !== undefined ? { maxOutputTokens: params.maxOutputTokens } : {}),
    ...(params.thinking && params.thinkingOk
      ? { thinkingConfig: { thinkingLevel: THINKING[levelFor(params.model, params.thinking)] } }
      : {}),
    ...(params.signal ? { abortSignal: params.signal } : {}),
  };
}

type Usage = { totalTokens?: number; thoughtsTokens?: number; model?: string };

function usageOf(res: { usageMetadata?: { totalTokenCount?: number; thoughtsTokenCount?: number }; modelVersion?: string }, model: string): Usage | undefined {
  if (!res.usageMetadata) return { model: res.modelVersion ?? model };
  return {
    totalTokens: res.usageMetadata.totalTokenCount,
    thoughtsTokens: res.usageMetadata.thoughtsTokenCount,
    model: res.modelVersion ?? model,
  };
}

const TRANSCRIBE_SYS = `You transcribe short microphone clips for a bilingual mental wellness app (Arabic and English).
Return ONLY the spoken words, in the same language(s) the speaker used. No quotation marks, labels, or commentary.
If the audio is silent, pure noise, or unintelligible, return an empty string.`;

/** Speech-to-text via Gemini multimodal input (e.g. WebM/Opus from MediaRecorder). */
export async function transcribeSpeechFromBase64(mimeType: string, base64: string): Promise<string> {
  const ai = getGenAI();
  if (!ai) throw new Error("GEMINI_API_KEY missing");
  const res = await withModels(GEMINI_FAST_MODEL, (model, thinkingOk) =>
    ai.models.generateContent({
      model,
      contents: createUserContent([createPartFromBase64(base64, mimeType)]),
      config: baseConfig({
        model,
        systemInstruction: TRANSCRIBE_SYS,
        maxOutputTokens: 1024,
        safetySettings: SAFETY_CHAT,
        thinking: "minimal",
        thinkingOk,
      }),
    }),
  );
  return (res.text ?? "").trim();
}

export async function generateOnce(params: {
  model?: string;
  systemInstruction: string;
  messages: AIMessageInput[];
  thinking?: Thinking;
  safetySettings: SafetySetting[];
  maxOutputTokens?: number;
}): Promise<{ text: string; usage?: Usage }> {
  const ai = getGenAI();
  if (!ai) throw new Error("GEMINI_API_KEY missing");
  const { res, model } = await withModels(params.model ?? GEMINI_MODEL, async (m, thinkingOk) => ({
    model: m,
    res: await ai.models.generateContent({
      model: m,
      contents: toContents(params.messages),
      config: baseConfig({ ...params, model: m, thinkingOk }),
    }),
  }));
  return { text: res.text ?? "", usage: usageOf(res, model) };
}

/** Structured output variant — returns parsed JSON via SDK `responseMimeType`. */
export async function generateJson<T>(params: {
  model?: string;
  systemInstruction: string;
  messages: AIMessageInput[];
  thinking?: Thinking;
  safetySettings: SafetySetting[];
  schema: Schema;
  maxOutputTokens?: number;
}): Promise<{ data: T; usage?: Usage }> {
  const ai = getGenAI();
  if (!ai) throw new Error("GEMINI_API_KEY missing");
  const { res, model } = await withModels(params.model ?? GEMINI_FAST_MODEL, async (m, thinkingOk) => ({
    model: m,
    res: await ai.models.generateContent({
      model: m,
      contents: toContents(params.messages),
      config: {
        ...baseConfig({ ...params, model: m, thinking: params.thinking ?? "minimal", thinkingOk }),
        responseMimeType: "application/json",
        responseSchema: params.schema,
      },
    }),
  }));
  const raw = (res.text ?? "{}").trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  try {
    return { data: JSON.parse(raw) as T, usage: usageOf(res, model) };
  } catch {
    throw new Error(`Gemini returned non-JSON: ${raw.slice(0, 200)}`);
  }
}

/**
 * Streaming chat. The fallback chain only applies to the *setup* call —
 * once tokens are flowing we can't transparently switch models.
 */
export async function generateStream(params: {
  model?: string;
  systemInstruction: string;
  messages: AIMessageInput[];
  thinking?: Thinking;
  safetySettings: SafetySetting[];
  signal?: AbortSignal;
  maxOutputTokens?: number;
}) {
  const ai = getGenAI();
  if (!ai) throw new Error("GEMINI_API_KEY missing");
  return withModels(params.model ?? GEMINI_MODEL, (model, thinkingOk) =>
    ai.models.generateContentStream({
      model,
      contents: toContents(params.messages),
      config: baseConfig({ ...params, model, thinkingOk }),
    }),
  );
}
