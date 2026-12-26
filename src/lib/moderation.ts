const digitWords: Record<string, string> = {
  zero: "0", oh: "0", shunya: "0", sunya: "0", ek: "1", one: "1", do: "2", two: "2",
  teen: "3", tin: "3", three: "3", char: "4", chaar: "4", four: "4", paanch: "5", panch: "5", five: "5",
  chhe: "6", che: "6", six: "6", saat: "7", sat: "7", seven: "7", aath: "8", ath: "8", eight: "8",
  nau: "9", no: "9", nine: "9", शून्य: "0", एक: "1", दो: "2", तीन: "3", चार: "4", पांच: "5", पाँच: "5",
  छह: "6", छः: "6", सात: "7", आठ: "8", नौ: "9",
};

export function redactIndianPhoneNumbers(input: string) {
  let text = input;
  let changed = false;
  const phone = /(?<!\d)(?:\+?91[\s().,-]*)?[6-9](?:[\s().,-]*\d){9}(?!\d)/g;
  text = text.replace(phone, () => { changed = true; return "######"; });

  const words = /\b(?:zero|oh|shunya|sunya|ek|one|do|two|teen|tin|three|char|chaar|four|paanch|panch|five|chhe|che|six|saat|sat|seven|aath|ath|eight|nau|no|nine)\b|शून्य|एक|दो|तीन|चार|पांच|पाँच|छह|छः|सात|आठ|नौ/giu;
  text = text.replace(words, (token) => {
    const value = digitWords[token.toLowerCase()];
    return value ? ` ${value} ` : token;
  });
  const spelledPhone = /\b\d(?:[\s().,-]*\d){9}\b/g;
  text = text.replace(spelledPhone, () => { changed = true; return " ###### "; });
  return { text, changed };
}

export function inspectMessage(input: string) {
  const redacted = redactIndianPhoneNumbers(input);
  const text = redacted.text;
  const signals: string[] = [];
  if (/\b(?:otp|one[ -]?time password|verification code|upi pin|payment pin|atm pin|password|cvv)\b/i.test(text)) signals.push("sensitive-code");
  if (/(?:https?:\/\/|www\.|\b(?:wa\.me|t\.me|bit\.ly|tinyurl\.com)\b|\b[a-z0-9.-]+\.(?:com|in|net|org|co|io|me|app|xyz)\b|\b[a-z0-9.-]+\s+dot\s+(?:com|in|net|org)\b)/i.test(text)) signals.push("external-link");
  if (/\b(?:pay|send|transfer|deposit)\b.{0,36}\b(?:outside|direct|personal|my account|upi|cash first)\b/i.test(text)
    || /\b(?:outside|direct)\b.{0,36}\b(?:payment|deal|transaction|app)\b/i.test(text)) signals.push("off-platform-payment");
  const blocked = signals.length > 0;
  return {
    text,
    phoneRedacted: redacted.changed,
    signals,
    blocked,
    notice: redacted.changed ? "Phone-number sharing is not allowed in this chat." :
      blocked ? "This message was held for safety. Do not share OTPs, PINs, passwords, payment details, or external payment requests." : "",
  };
}

export function isValidPhotoMeta(file: { type: string; size: number; width: number; height: number }) {
  return ["image/jpeg", "image/png", "image/webp", "image/avif"].includes(file.type)
    && file.size > 0 && file.size <= 8 * 1024 * 1024
    && file.width >= 320 && file.height >= 240 && file.width <= 6000 && file.height <= 6000;
}
