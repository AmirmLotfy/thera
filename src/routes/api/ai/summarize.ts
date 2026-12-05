import { createFileRoute } from "@tanstack/react-router";
import { Type, type Schema } from "@google/genai";
import { generateJson, hasGenAIKey } from "@/lib/ai/genai.server";
import { GEMINI_MODEL } from "@/lib/ai/config";
import { SESSION_SUMMARY_SYS } from "@/lib/ai/prompts";
import { SAFETY_SUMMARIZE } from "@/lib/ai/safety";
import { verifyIdToken, adminDb } from "@/lib/firebase.server";
import { rateLimit } from "@/lib/rate-limit.server";

type SummarizeRequest = {
  raw: string;
  sessionId?: string;
};

type SummaryResult = {
  summaryEn: string;
  summaryAr: string;
  nextStepsEn: string[];
  nextStepsAr: string[];
};

const SUMMARY_SCHEMA: Schema = {
  type: Type.OBJECT,
  properties: {
    summaryEn: { type: Type.STRING, description: "4-6 sentence warm summary in English, second person" },
    summaryAr: { type: Type.STRING, description: "Same summary in Modern Standard Arabic" },
    nextStepsEn: { type: Type.ARRAY, items: { type: Type.STRING }, description: "2-3 gentle next steps (English)" },
    nextStepsAr: { type: Type.ARRAY, items: { type: Type.STRING }, description: "2-3 gentle next steps (Arabic)" },
  },
  required: ["summaryEn", "summaryAr", "nextStepsEn", "nextStepsAr"],
};

function compose(summary: string, steps: string[]): string {
  const list = steps.filter(Boolean).map((s) => `• ${s}`).join("\n");
  return list ? `${summary.trim()}\n\n${list}` : summary.trim();
}

export const Route = createFileRoute("/api/ai/summarize")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const decoded = await verifyIdToken(request);
        if (!decoded) return new Response("Unauthorized", { status: 401 });
        if (!rateLimit(`summarize:${decoded.uid}`, 10, 60_000)) {
          return Response.json({ error: "rate_limited" }, { status: 429 });
        }
        let body: SummarizeRequest;
        try { body = await request.json() as SummarizeRequest; }
        catch { return new Response("Bad JSON", { status: 400 }); }
        const raw = String(body?.raw ?? "").slice(0, 12000);
        const sessionId = body?.sessionId;
        if (raw.trim().length < 20) return new Response("raw too short", { status: 400 });

        const db = adminDb();
        // Only the session's therapist (or an admin) may summarize / write back.
        if (sessionId && db) {
          const s = await db.collection("sessions").doc(sessionId).get();
          const isAdmin = (decoded as { role?: string }).role === "admin";
          if (!s.exists) return new Response("Session not found", { status: 404 });
          if (s.data()?.therapistId !== decoded.uid && !isAdmin) {
            return new Response("Forbidden", { status: 403 });
          }
        }

        if (!hasGenAIKey()) {
          return Response.json({
            summaryEn: "(Demo mode — set GEMINI_API_KEY to generate real summaries.)",
            summaryAr: "(وضع تجريبي — أضف GEMINI_API_KEY لتوليد ملخصات حقيقية.)",
          });
        }

        let result: SummaryResult;
        let totalTokens: number | undefined;
        try {
          const out = await generateJson<SummaryResult>({
            model: GEMINI_MODEL,
            systemInstruction: SESSION_SUMMARY_SYS,
            messages: [{ role: "user", content: raw }],
            thinking: "low",
            safetySettings: SAFETY_SUMMARIZE,
            maxOutputTokens: 4096,
            schema: SUMMARY_SCHEMA,
          });
          result = out.data;
          totalTokens = out.usage?.totalTokens;
        } catch (err) {
          console.warn("[api/ai/summarize] model failed", err);
          return Response.json({ error: "ai_unavailable" }, { status: 502 });
        }

        const summaryEn = compose(result.summaryEn ?? "", result.nextStepsEn ?? []);
        const summaryAr = compose(result.summaryAr ?? "", result.nextStepsAr ?? []);
        const summary = `${summaryEn}\n\n---\n\n${summaryAr}`;

        if (sessionId && db) {
          try {
            const q = await db.collection("reports").where("sessionId", "==", sessionId).limit(1).get();
            if (!q.empty) {
              await q.docs[0].ref.update({
                summaryEn, summaryAr, summary,
                recommendations: result.nextStepsEn ?? [],
                updatedAt: new Date(),
              });
            }
          } catch (err) { console.warn("[api/ai/summarize] persist failed", err); }
        }

        if (db && totalTokens) {
          db.collection("adminLogs").add({
            kind: "system",
            payload: { route: "summarize", totalTokens },
            at: new Date(), createdAt: new Date(),
          }).catch(() => {});
        }

        return Response.json({ summary, summaryEn, summaryAr });
      },
    },
  },
});
