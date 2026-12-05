/**
 * Bilingual option sets for onboarding, matching and therapist profiles.
 * Values are stable ids stored in Firestore; labels are display-only.
 */
import type { Specialty } from "@/lib/types";

export type Opt<T extends string = string> = { id: T; en: string; ar: string };

export function label<T extends string>(opts: readonly Opt<T>[], id: T | string | null | undefined, ar: boolean): string {
  const o = opts.find((x) => x.id === id);
  return o ? (ar ? o.ar : o.en) : String(id ?? "");
}

export const SPECIALTY_OPTIONS: Opt<Specialty>[] = [
  { id: "anxiety", en: "Anxiety & worry", ar: "القلق والتوتر" },
  { id: "depression", en: "Low mood & depression", ar: "الاكتئاب وانخفاض المزاج" },
  { id: "relationships", en: "Relationships", ar: "العلاقات" },
  { id: "couples", en: "Couples & marriage", ar: "الأزواج والزواج" },
  { id: "parenting", en: "Parenting", ar: "التربية" },
  { id: "children", en: "Children", ar: "الأطفال" },
  { id: "teens", en: "Teens", ar: "المراهقون" },
  { id: "trauma", en: "Trauma & PTSD", ar: "الصدمات" },
  { id: "grief", en: "Grief & loss", ar: "الفقد والحزن" },
  { id: "work_stress", en: "Work stress & burnout", ar: "ضغوط العمل والاحتراق" },
  { id: "sleep", en: "Sleep", ar: "النوم" },
  { id: "adhd", en: "ADHD & focus", ar: "فرط الحركة وتشتت الانتباه" },
  { id: "self_esteem", en: "Self-esteem & confidence", ar: "تقدير الذات والثقة" },
  { id: "eating", en: "Eating & body image", ar: "الأكل وصورة الجسد" },
  { id: "addictions", en: "Addictions & habits", ar: "الإدمان والعادات" },
  { id: "general", en: "General wellbeing", ar: "الصحة النفسية العامة" },
];

/** What adults can pick as "what's on your mind" — ids map onto specialties for matching. */
export const ADULT_CONCERNS = SPECIALTY_OPTIONS.filter((o) => !["children", "teens", "parenting"].includes(o.id));

export const CHILD_CONCERNS: Opt[] = [
  { id: "behaviour", en: "Behaviour & tantrums", ar: "السلوك ونوبات الغضب" },
  { id: "anxiety", en: "Worries & fears", ar: "المخاوف والقلق" },
  { id: "school", en: "School & learning", ar: "المدرسة والتعلّم" },
  { id: "adhd", en: "Attention & hyperactivity", ar: "الانتباه وفرط الحركة" },
  { id: "autism", en: "Autism / development", ar: "التوحّد والنمو" },
  { id: "social", en: "Friends & social skills", ar: "الأصدقاء والمهارات الاجتماعية" },
  { id: "mood", en: "Sadness or withdrawal", ar: "الحزن أو الانطواء" },
  { id: "grief", en: "Loss, divorce or big change", ar: "فقد أو طلاق أو تغيير كبير" },
  { id: "screens", en: "Screens & gaming", ar: "الشاشات والألعاب" },
  { id: "sleep", en: "Sleep or eating", ar: "النوم أو الأكل" },
  { id: "bullying", en: "Bullying", ar: "التنمّر" },
];

export const TEEN_CONCERNS: Opt[] = [
  { id: "school", en: "School & exams pressure", ar: "ضغط الدراسة والامتحانات" },
  { id: "anxiety", en: "Anxiety or overthinking", ar: "القلق أو التفكير الزائد" },
  { id: "mood", en: "Feeling down", ar: "الإحساس بالحزن" },
  { id: "family", en: "Family", ar: "الأسرة" },
  { id: "friends", en: "Friends & fitting in", ar: "الأصدقاء والانتماء" },
  { id: "self_esteem", en: "How I see myself", ar: "نظرتي لنفسي" },
  { id: "anger", en: "Anger", ar: "الغضب" },
  { id: "identity", en: "Figuring out who I am", ar: "اكتشاف نفسي" },
  { id: "online", en: "Social media & online stuff", ar: "السوشيال ميديا" },
  { id: "sleep", en: "Sleep", ar: "النوم" },
];

export const GOALS: Opt[] = [
  { id: "feel_better", en: "Feel calmer day to day", ar: "أن أشعر بهدوء أكثر يوميًا" },
  { id: "understand", en: "Understand myself better", ar: "أن أفهم نفسي أكثر" },
  { id: "cope", en: "Learn practical coping tools", ar: "أدوات عملية للتعامل" },
  { id: "relationships", en: "Improve my relationships", ar: "تحسين علاقاتي" },
  { id: "decision", en: "Work through a decision", ar: "اتخاذ قرار مهم" },
  { id: "heal", en: "Heal from something painful", ar: "التعافي من تجربة مؤلمة" },
  { id: "habits", en: "Build healthier habits", ar: "بناء عادات صحية" },
  { id: "talk", en: "Just have someone to talk to", ar: "أحتاج شخصًا أتحدث معه" },
];

export const PRIOR_THERAPY: Opt<"never" | "past" | "current">[] = [
  { id: "never", en: "This is my first time", ar: "هذه أول مرة" },
  { id: "past", en: "I've had therapy before", ar: "جرّبت العلاج من قبل" },
  { id: "current", en: "I'm seeing someone now", ar: "أتابع مع معالج حاليًا" },
];

export const GENDER_PREF: Opt<"any" | "female" | "male">[] = [
  { id: "any", en: "No preference", ar: "لا يهم" },
  { id: "female", en: "Female therapist", ar: "معالِجة" },
  { id: "male", en: "Male therapist", ar: "معالِج" },
];

export const SESSION_LANGS: Opt<"ar" | "en" | "either">[] = [
  { id: "ar", en: "Arabic", ar: "العربية" },
  { id: "en", en: "English", ar: "الإنجليزية" },
  { id: "either", en: "Either is fine", ar: "أيّهما" },
];

export const TIME_PREFS: Opt[] = [
  { id: "morning", en: "Mornings", ar: "الصباح" },
  { id: "afternoon", en: "Afternoons", ar: "بعد الظهر" },
  { id: "evening", en: "Evenings", ar: "المساء" },
  { id: "weekend", en: "Weekends", ar: "عطلة نهاية الأسبوع" },
];

/** Budget per session in EGP (major units); `max` null = no limit. */
export const BUDGETS: (Opt & { max: number | null })[] = [
  { id: "lt600", en: "Under E£600", ar: "أقل من ٦٠٠ ج.م", max: 600 },
  { id: "lt1000", en: "E£600–1,000", ar: "٦٠٠–١٠٠٠ ج.م", max: 1000 },
  { id: "lt1500", en: "E£1,000–1,500", ar: "١٠٠٠–١٥٠٠ ج.م", max: 1500 },
  { id: "any", en: "Flexible", ar: "مرن", max: null },
];

export const APPROACHES: Opt[] = [
  { id: "cbt", en: "CBT", ar: "العلاج المعرفي السلوكي" },
  { id: "dbt", en: "DBT", ar: "العلاج الجدلي السلوكي" },
  { id: "act", en: "ACT", ar: "علاج القبول والالتزام" },
  { id: "psychodynamic", en: "Psychodynamic", ar: "الديناميكي النفسي" },
  { id: "emdr", en: "EMDR", ar: "EMDR" },
  { id: "family_systems", en: "Family systems", ar: "العلاج الأسري" },
  { id: "mindfulness", en: "Mindfulness-based", ar: "قائم على اليقظة الذهنية" },
  { id: "solution_focused", en: "Solution-focused", ar: "المركّز على الحلول" },
  { id: "play", en: "Play therapy", ar: "العلاج باللعب" },
  { id: "humanistic", en: "Humanistic / person-centred", ar: "الإنساني" },
];

export const AGE_GROUPS: Opt[] = [
  { id: "children", en: "Children (4–12)", ar: "أطفال (٤–١٢)" },
  { id: "teens", en: "Teens (13–17)", ar: "مراهقون (١٣–١٧)" },
  { id: "adults", en: "Adults", ar: "بالغون" },
  { id: "couples", en: "Couples", ar: "أزواج" },
  { id: "families", en: "Families", ar: "عائلات" },
];

export const SESSION_LENGTHS = [45, 50, 60] as const;

/** PHQ-2 + GAD-2: a short, validated, non-diagnostic wellbeing check. */
export const WELLBEING_QUESTIONS: (Opt & { scale: "phq" | "gad" })[] = [
  { id: "phq1", scale: "phq", en: "Little interest or pleasure in doing things", ar: "قلة الاهتمام أو المتعة في فعل الأشياء" },
  { id: "phq2", scale: "phq", en: "Feeling down, depressed, or hopeless", ar: "الشعور بالحزن أو الاكتئاب أو اليأس" },
  { id: "gad1", scale: "gad", en: "Feeling nervous, anxious, or on edge", ar: "الشعور بالتوتر أو القلق أو العصبية" },
  { id: "gad2", scale: "gad", en: "Not being able to stop or control worrying", ar: "عدم القدرة على إيقاف القلق أو التحكم فيه" },
];

export const FREQUENCY: Opt<"0" | "1" | "2" | "3">[] = [
  { id: "0", en: "Not at all", ar: "إطلاقًا" },
  { id: "1", en: "Several days", ar: "عدة أيام" },
  { id: "2", en: "More than half the days", ar: "أكثر من نصف الأيام" },
  { id: "3", en: "Nearly every day", ar: "تقريبًا كل يوم" },
];

export type WellbeingAnswers = Partial<Record<"phq1" | "phq2" | "gad1" | "gad2", number>>;

export function scoreWellbeing(a: WellbeingAnswers) {
  const phq = (a.phq1 ?? 0) + (a.phq2 ?? 0);
  const gad = (a.gad1 ?? 0) + (a.gad2 ?? 0);
  // ≥3 on either 2-item scale is the standard "worth talking to a professional" threshold.
  return { phq2: phq, gad2: gad, elevated: phq >= 3 || gad >= 3 };
}

/** Score therapists against a patient's intake — higher is better. */
export function matchScore(
  intake: { concerns?: string[]; sessionLanguage?: string; genderPref?: string; budgetMaxEgp?: number | null; ageGroup?: string },
  t: { specialties?: string[]; languages?: string[]; gender?: string | null; pricePerSession?: number; currency?: string; ageGroups?: string[]; rating?: number },
): number {
  let s = 0;
  const specs = new Set(t.specialties ?? []);
  for (const c of intake.concerns ?? []) if (specs.has(c)) s += 3;
  if (intake.sessionLanguage && intake.sessionLanguage !== "either" && (t.languages ?? []).includes(intake.sessionLanguage)) s += 2;
  if (intake.genderPref && intake.genderPref !== "any" && t.gender === intake.genderPref) s += 2;
  if (intake.budgetMaxEgp && (t.currency ?? "EGP") === "EGP" && (t.pricePerSession ?? 0) / 100 <= intake.budgetMaxEgp) s += 2;
  if (intake.ageGroup && (t.ageGroups ?? []).includes(intake.ageGroup)) s += 2;
  s += Math.min(1, (t.rating ?? 0) / 5);
  return s;
}
