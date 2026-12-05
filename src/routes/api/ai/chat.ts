import { createFileRoute } from "@tanstack/react-router";
import { FieldValue } from "firebase-admin/firestore";
import { CHAT_MAX_MESSAGE_CHARS, CHAT_MAX_OUTPUT_TOKENS, CHAT_MESSAGE_WINDOW_MAX, GEMINI_FAST_MODEL } from "@/lib/ai/config";
import { generateStream, generateJson, hasGenAIKey } from "@/lib/ai/genai.server";
import {
  fastCrisisCheck,
  affectHeuristicCheck,
  systemPromptFor,
  crisisReplyFor,
  crisisClassifierSystemInstruction,
} from "@/lib/ai/prompts";
import { SAFETY_CHAT, SAFETY_CLASSIFIER } from "@/lib/ai/safety";
import { verifyIdToken, adminDb } from "@/lib/firebase.server";
import { rateLimit } from "@/lib/rate-limit.server";
import type { Role } from "@/lib/auth";
import { Type, type Schema } from "@google/genai";

type ChatRequest = {
  messages: { role: "user" | "assistant"; content: string }[];
  role?: Role;
  locale?: "en" | "ar";
  conversationId?: string;
};

const ROLES: Role[] = ["adult", "parent", "teen", "therapist", "admin"];

function sanitize(messages: unknown): ChatRequest["messages"] {
  if (!Array.isArray(messages)) return [];
  return messages
    .filter((m): m is { role: string; content: string } =>
      !!m && typeof m === "object" && typeof (m as { content?: unknown }).content === "string")
    .map((m) => ({
      role: m.role === "assistant" ? "assistant" as const : "user" as const,
      content: m.content.slice(0, CHAT_MAX_MESSAGE_CHARS),
    }))
    .filter((m) => m.content.trim().length > 0);
}

function trimChatWindow(messages: ChatRequest["messages"]): ChatRequest["messages"] {
  // Gemini requires the conversation to start with a user turn; drop the
  // UI greeting (assistant) and anything before the window.
  let slice = messages.length > CHAT_MESSAGE_WINDOW_MAX ? messages.slice(-CHAT_MESSAGE_WINDOW_MAX) : messages;
  while (slice.length > 0 && slice[0].role !== "user") slice = slice.slice(1);
  return slice.length > 0 ? slice : messages.slice(-1);
}

function sseHeaders(): HeadersInit {
  return {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  };
}

function sseEvent(event: string, payload: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
}

function oneShot(events: [string, unknown][]): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const [e, p] of events) controller.enqueue(enc.encode(sseEvent(e, p)));
      controller.close();
    },
  });
  return new Response(stream, { headers: sseHeaders() });
}

const CRISIS_CLASSIFIER_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    crisis: { type: Type.BOOLEAN },
    confidence: { type: Type.NUMBER },
    reason: { type: Type.STRING },
  },
  required: ["crisis", "confidence", "reason"],
};

export const Route = createFileRoute("/api/ai/chat")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const decoded = await verifyIdToken(request);
        if (!decoded) return new Response("Unauthorized", { status: 401 });
        const uid = decoded.uid;

        if (!rateLimit(`chat:${uid}`, 20, 60_000)) {
          return oneShot([["error", { message: "rate_limited" }]]);
        }

        let body: ChatRequest;
        try { body = await request.json() as ChatRequest; }
        catch { return new Response("Bad JSON", { status: 400 }); }

        const messages = sanitize(body?.messages);
        const role: Role = ROLES.includes(body?.role as Role) ? (body.role as Role) : "adult";
        const locale = body?.locale === "ar" ? "ar" : "en";
        if (messages.length === 0) return new Response("messages[] required", { status: 400 });

        const latestUser = [...messages].reverse().find((m) => m.role === "user");
        const userText = latestUser?.content ?? "";

        const db = adminDb();

        // Resolve (or create) the conversation so every turn lands in ONE thread.
        let convRef: FirebaseFirestore.DocumentReference | null = null;
        let convExists = false;
        if (db) {
          if (body.conversationId && /^[A-Za-z0-9_-]{6,64}$/.test(body.conversationId)) {
            const ref = db.collection("aiConversations").doc(body.conversationId);
            const snap = await ref.get();
            if (snap.exists && snap.data()?.uid === uid) {
              convRef = ref;
              convExists = true;
            }
          }
          if (!convRef) convRef = db.collection("aiConversations").doc();
        }
        const conversationId = convRef?.id ?? null;

        async function persist(reply: string, extra: { crisis?: boolean; model?: string; totalTokens?: number } = {}) {
          if (!db || !convRef) return;
          try {
            const now = new Date();
            if (!convExists) {
              await convRef.set({
                uid, role,
                title: userText.slice(0, 80) || "New conversation",
                lastMessage: reply.slice(0, 240),
                messageCount: 2,
                crisis: !!extra.crisis,
                createdAt: now, updatedAt: now,
              });
              convExists = true;
            } else {
              await convRef.update({
                lastMessage: reply.slice(0, 240),
                messageCount: FieldValue.increment(2),
                ...(extra.crisis ? { crisis: true } : {}),
                updatedAt: now,
              });
            }
            const batch = db.batch();
            batch.set(convRef.collection("messages").doc(), { uid, role: "user", content: userText, createdAt: now });
            batch.set(convRef.collection("messages").doc(), {
              uid, role: "assistant", content: reply, crisis: !!extra.crisis,
              createdAt: new Date(now.getTime() + 1),
            });
            if (extra.totalTokens) {
              batch.set(db.collection("adminLogs").doc(), {
                kind: "system",
                payload: { route: "chat", totalTokens: extra.totalTokens, model: extra.model ?? null, uid },
                at: now, createdAt: now,
              });
            }
            await batch.commit();
          } catch (err) {
            console.warn("[api/ai/chat] persist failed", err);
          }
        }

        async function logCrisis(via: string) {
          if (!db) return;
          try {
            await db.collection("adminLogs").add({
              kind: "crisis_flag",
              uid, text: userText.slice(0, 500), severity: "high",
              payload: { via, conversationId },
              at: new Date(), createdAt: new Date(),
            });
          } catch (err) { console.warn("[api/ai/chat] log failed", err); }
        }

        async function crisisResponse(via: string) {
          await logCrisis(via);
          const reply = crisisReplyFor(locale, userText);
          await persist(reply, { crisis: true });
          return oneShot([
            ["crisis", { hotlines: true }],
            ["delta", { text: reply }],
            ["done", { crisis: true, conversationId }],
          ]);
        }

        // Stage 1: Regex fast-path — bypass the model entirely
        if (fastCrisisCheck(userText)) return crisisResponse("regex");

        const aiReady = hasGenAIKey();

        // Stage 2: Affect heuristic + fast LLM classifier for ambiguous messages
        if (aiReady && affectHeuristicCheck(userText)) {
          try {
            const { data } = await generateJson<{ crisis: boolean; confidence: number; reason: string }>({
              model: GEMINI_FAST_MODEL,
              systemInstruction: crisisClassifierSystemInstruction(locale, userText),
              messages: [{ role: "user", content: userText }],
              thinking: "minimal",
              safetySettings: SAFETY_CLASSIFIER,
              maxOutputTokens: 256,
              schema: CRISIS_CLASSIFIER_SCHEMA,
            });
            if (data.crisis && data.confidence >= 0.7) return crisisResponse("llm");
          } catch (err) {
            console.warn("[api/ai/chat] classifier error", err);
          }
        }

        if (!aiReady) {
          const demoReply = locale === "ar"
            ? "أنا هنا معك. أخبرني المزيد. (وضع تجريبي — أضف GEMINI_API_KEY لتفعيل الردود الحقيقية.)"
            : "I hear you. Tell me more. (Demo mode — set GEMINI_API_KEY to enable real replies.)";
          return oneShot([["delta", { text: demoReply }], ["done", { crisis: false, demo: true, conversationId: null }]]);
        }

        const trimmedMessages = trimChatWindow(messages);
        let streamIter: Awaited<ReturnType<typeof generateStream>>;
        try {
          streamIter = await generateStream({
            systemInstruction: systemPromptFor(role, locale),
            messages: trimmedMessages,
            thinking: "low",
            signal: request.signal,
            safetySettings: SAFETY_CHAT,
            maxOutputTokens: CHAT_MAX_OUTPUT_TOKENS,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn("[api/ai/chat] generateStream setup failed", msg);
          return oneShot([["error", { message: "ai_unavailable" }]]);
        }

        const enc = new TextEncoder();
        let full = "";
        let totalTokens = 0;
        let model: string | undefined;
        const stream = new ReadableStream<Uint8Array>({
          async start(controller) {
            try {
              for await (const chunk of streamIter) {
                if (request.signal?.aborted) break;
                if (chunk.usageMetadata?.totalTokenCount) totalTokens = chunk.usageMetadata.totalTokenCount;
                if (chunk.modelVersion) model = chunk.modelVersion;
                const text = chunk.text ?? "";
                if (!text) continue;
                full += text;
                controller.enqueue(enc.encode(sseEvent("delta", { text })));
              }
              if (!full.trim()) {
                // Blocked by safety filters or empty completion.
                full = locale === "ar"
                  ? "أنا هنا معك. هل يمكنك أن تخبرني أكثر عمّا تشعر به الآن؟"
                  : "I'm here with you. Could you tell me a little more about how you're feeling right now?";
                controller.enqueue(enc.encode(sseEvent("delta", { text: full })));
              }
              controller.enqueue(enc.encode(sseEvent("done", { crisis: false, conversationId })));
              await persist(full, { totalTokens, model });
            } catch (err) {
              if (!request.signal?.aborted) {
                console.warn("[api/ai/chat] stream failed", err);
                controller.enqueue(enc.encode(sseEvent("error", { message: "stream_failed" })));
              }
            } finally {
              controller.close();
            }
          },
        });

        return new Response(stream, { headers: sseHeaders() });
      },
    },
  },
});
