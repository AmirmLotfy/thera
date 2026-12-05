/** Prebuilt voices verified with gemini-4-live (2026-12). Shared by server and client. */
export const LIVE_VOICES = [
  { id: "Kore", en: "Kore · calm", ar: "كوري · هادئ" },
  { id: "Aoede", en: "Aoede · warm", ar: "أويدي · دافئ" },
  { id: "Zephyr", en: "Zephyr · bright", ar: "زفير · مشرق" },
  { id: "Puck", en: "Puck · upbeat", ar: "باك · حيوي" },
  { id: "Charon", en: "Charon · deep", ar: "كارون · عميق" },
] as const;

export type LiveVoiceId = (typeof LIVE_VOICES)[number]["id"];
export const LIVE_VOICE_IDS: readonly string[] = LIVE_VOICES.map((v) => v.id);
