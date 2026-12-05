import { createFileRoute } from "@tanstack/react-router";
import { Modality } from "@google/genai";
import { getGenAI, hasGenAIKey } from "@/lib/ai/genai.server";
import { GEMINI_LIVE_MODEL, GEMINI_LIVE_VOICE } from "@/lib/ai/config";
import { systemPromptFor } from "@/lib/ai/prompts";
import { adminDb, resolveRole, verifyIdToken } from "@/lib/firebase.server";
import { rateLimit } from "@/lib/rate-limit.server";
import { LIVE_VOICE_IDS } from "@/lib/ai/live-voices";
import type { Role } from "@/lib/auth";

/** Client ends the call at this point; the token outlives it by a margin. */
const MAX_SESSION_SECONDS = 10 * 60;

const ROLES: Role[] = ["adult", "parent", "teen", "therapist", "admin"];

function voiceAddendum(ar: boolean): string {
  return ar
    ? `هذه محادثة صوتية مباشرة:
- تحدّث بشكل طبيعي وموجز (جملتان إلى أربع جمل)، دون قوائم أو رموز أو تنسيق.
- أجب بنفس اللغة واللهجة التي يتحدث بها المستخدم.
- إذا ذكر المستخدم أنه يفكر في إيذاء نفسه أو الانتحار أو أنه في خطر: قل بوضوح أرقام الطوارئ في مصر: ١٢٣ للإسعاف، و١٦٣٢٨ لخط الصحة النفسية، وشجّعه على الاتصال الآن أو التحدث مع شخص قريب منه.
- ابدأ بتحية قصيرة دافئة واسأله كيف يشعر اليوم.`
    : `This is a live spoken conversation:
- Speak naturally and briefly (two to four sentences). No lists, symbols or formatting.
- Reply in the same language and dialect the user speaks (Arabic or English).
- If the user mentions wanting to harm themselves, suicide, or being in danger: clearly say the Egypt emergency numbers — 123 for ambulance and 16328 for the mental health hotline — and encourage them to call now or reach someone they trust.
- Open with a short, warm greeting and ask how they are feeling today.`;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
}

/**
 * Issues a single-use, short-lived Gemini Live token. The model, voice and
 * system instruction are locked into the token, so the browser can open a
 * voice session directly with Google without seeing the API key and without
 * being able to change Thera's safety instructions.
 */
export const Route = createFileRoute("/api/ai/live-token")({
  server: {
    handlers: {
      POST: async ({ request }) => {
        const decoded = await verifyIdToken(request);
        if (!decoded) return json({ ok: false, error: "unauthorized" }, 401);
        if (!rateLimit(`live:${decoded.uid}`, 6, 10 * 60_000)) return json({ ok: false, error: "rate_limited" }, 429);
        if (!hasGenAIKey()) return json({ ok: false, error: "no_api_key" }, 503);
        const ai = getGenAI();
        if (!ai) return json({ ok: false, error: "no_api_key" }, 503);

        let body: { locale?: string; voice?: string } = {};
        try { body = (await request.json()) as typeof body; } catch { /* defaults */ }
        const locale = body.locale === "ar" ? "ar" : "en";
        const voice = LIVE_VOICE_IDS.includes(body.voice ?? "") ? body.voice! : GEMINI_LIVE_VOICE;
        const resolved = await resolveRole(decoded as { uid: string } & Record<string, unknown>);
        const role: Role = ROLES.includes(resolved as Role) ? (resolved as Role) : "adult";

        const systemInstruction = `${systemPromptFor(role, locale)}\n\n${voiceAddendum(locale === "ar")}`;
        const now = Date.now();
        try {
          const token = await ai.authTokens.create({
            config: {
              uses: 1,
              expireTime: new Date(now + (MAX_SESSION_SECONDS + 5 * 60) * 1000).toISOString(),
              newSessionExpireTime: new Date(now + 60_000).toISOString(),
              liveConnectConstraints: {
                model: GEMINI_LIVE_MODEL,
                config: {
                  responseModalities: [Modality.AUDIO],
                  systemInstruction,
                  inputAudioTranscription: {},
                  outputAudioTranscription: {},
                  speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
                },
              },
              httpOptions: { apiVersion: "v1beta" },
            },
          });
          if (!token.name) throw new Error("empty token");

          const db = adminDb();
          if (db) {
            void db.collection("adminLogs").add({
              kind: "system",
              payload: { route: "live-token", uid: decoded.uid, role, model: GEMINI_LIVE_MODEL, voice },
              at: new Date(), createdAt: new Date(),
            }).catch(() => undefined);
          }

          return json({ ok: true, token: token.name, model: GEMINI_LIVE_MODEL, voice, maxSeconds: MAX_SESSION_SECONDS });
        } catch (err) {
          console.warn("[api/ai/live-token]", err instanceof Error ? err.message : err);
          return json({ ok: false, error: "token_failed" }, 502);
        }
      },
    },
  },
});
