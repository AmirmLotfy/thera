/**
 * Central Gemini settings (server-only). Override via env in deployment.
 *
 * Model IDs: https://aistudio.google.com/docs/models (checked 2026-12).
 *
 *  - GEMINI_MODEL       → user-facing chat + therapist summaries. On the paid
 *                         tier 3.8 Flash (stable) was the most consistent:
 *                         ~4 s to first token; 4 Hydrogen ranged 4–30 s and
 *                         returned 503 "high demand", so it is the fallback.
 *  - GEMINI_FAST_MODEL  → classifiers, intake JSON, speech-to-text.
 *  - GEMINI_LIVE_MODEL  → real-time voice conversations (Live API).
 *
 * Best practice for Gemini 3+/4: control effort with `thinkingLevel` only.
 * `temperature`, `topP`, `topK` and `thinkingBudget` are deprecated (ignored
 * today, rejected with HTTP 400 by future models), so we never send them.
 */
export const GEMINI_MODEL =
  process.env.GEMINI_MODEL?.trim() || "gemini-3.8-flash";

export const GEMINI_FAST_MODEL =
  process.env.GEMINI_FAST_MODEL?.trim() || "gemini-3.5-flash-lite";

/**
 * Tried in order when a model is retired / unknown (404) or rejects the
 * request shape (400). Keeps the AI working if Google retires a model again.
 */
export const GEMINI_FALLBACK_MODELS: string[] = (
  process.env.GEMINI_FALLBACK_MODELS?.split(",").map((s) => s.trim()).filter(Boolean)
  ?? ["gemini-4-hydrogen", "gemini-3.6-flash", "gemini-3.5-flash-lite"]
);

/** Real-time voice model for the Live API (native audio in/out). */
export const GEMINI_LIVE_MODEL =
  process.env.GEMINI_LIVE_MODEL?.trim() || "gemini-4-live";

/** Prebuilt voice for live voice chat. */
export const GEMINI_LIVE_VOICE = process.env.GEMINI_LIVE_VOICE?.trim() || "Kore";

/** Gemini API version for @google/genai (default in SDK is v1beta). */
export const GEMINI_API_VERSION = process.env.GEMINI_API_VERSION?.trim() || "v1beta";

const nEnv = (key: string, fallback: number): number => {
  const v = Number(process.env[key]);
  return Number.isFinite(v) && v > 0 ? v : fallback;
};

/** Cap streamed chat replies for cost and runaway length. */
export const CHAT_MAX_OUTPUT_TOKENS = Math.min(
  8192,
  Math.max(256, nEnv("GEMINI_CHAT_MAX_OUTPUT_TOKENS", 2048)),
);

/** Max messages (user + assistant) sent to the model after trimming. */
export const CHAT_MESSAGE_WINDOW_MAX = Math.min(
  80,
  Math.max(8, nEnv("GEMINI_CHAT_MESSAGE_WINDOW_MAX", 40)),
);

/** Max characters accepted per message from the client. */
export const CHAT_MAX_MESSAGE_CHARS = 4000;
