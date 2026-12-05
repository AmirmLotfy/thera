/**
 * Test-mode card gateway ("Thera Sandbox Pay").
 *
 * Only the published test numbers below are accepted — anything else is
 * rejected in the browser before submission, so real card details are never
 * collected or sent anywhere. The browser sends the *scenario* key to the
 * server, never the card number. No real money moves.
 */

export type CardScenario =
  | "success"
  | "success_mastercard"
  | "success_debit"
  | "declined"
  | "insufficient_funds"
  | "expired_card"
  | "requires_3ds";

export type TestCard = {
  number: string;
  brand: "visa" | "mastercard";
  scenario: CardScenario;
  labelEn: string;
  labelAr: string;
};

export const TEST_CARDS: TestCard[] = [
  { number: "4242424242424242", brand: "visa", scenario: "success", labelEn: "Payment succeeds", labelAr: "دفع ناجح" },
  { number: "5555555555554444", brand: "mastercard", scenario: "success_mastercard", labelEn: "Payment succeeds (Mastercard)", labelAr: "دفع ناجح (ماستركارد)" },
  { number: "4000056655665556", brand: "visa", scenario: "success_debit", labelEn: "Debit card succeeds", labelAr: "بطاقة خصم — ناجح" },
  { number: "4000002760003184", brand: "visa", scenario: "requires_3ds", labelEn: "Asks for a one-time code (use 123456)", labelAr: "يطلب رمز تحقق (استخدم 123456)" },
  { number: "4000000000000002", brand: "visa", scenario: "declined", labelEn: "Card declined", labelAr: "رفض البطاقة" },
  { number: "4000000000009995", brand: "visa", scenario: "insufficient_funds", labelEn: "Insufficient funds", labelAr: "رصيد غير كافٍ" },
  { number: "4000000000000069", brand: "visa", scenario: "expired_card", labelEn: "Expired card", labelAr: "بطاقة منتهية" },
];

export const TEST_OTP = "123456";

export function digitsOnly(v: string) {
  return v.replace(/\D/g, "");
}

export function formatCardNumber(v: string) {
  return digitsOnly(v).slice(0, 16).replace(/(\d{4})(?=\d)/g, "$1 ");
}

export function luhnValid(num: string) {
  const d = digitsOnly(num);
  if (d.length < 12) return false;
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0;
}

export function findTestCard(num: string): TestCard | undefined {
  const d = digitsOnly(num);
  return TEST_CARDS.find((c) => c.number === d);
}

export function expiryValid(mmYY: string, now = new Date()) {
  const m = /^(\d{2})\s*\/\s*(\d{2})$/.exec(mmYY.trim());
  if (!m) return false;
  const month = Number(m[1]);
  const year = 2000 + Number(m[2]);
  if (month < 1 || month > 12) return false;
  const endOfMonth = new Date(year, month, 0, 23, 59, 59);
  return endOfMonth.getTime() >= now.getTime();
}

export const SCENARIOS: CardScenario[] = TEST_CARDS.map((c) => c.scenario);
