import { MAX_EVIDENCE, MAX_EXCERPT_CHARS, visibleText } from '@nightgoose/core';

// Evidence Excerpts: a few lines from the Team's Source that show why an Alert fired, redacted
// here in the Agent before anything leaves it (ADR 0001). Redaction
// errs towards hiding too much: a hidden word costs a look in the Source, a leaked secret
// costs far more. Every pattern is bounded or anchored so a hostile line cannot make it slow.

const REDACTED = '[redacted]';
// Longer lines are cut before redaction; only the first MAX_EXCERPT_CHARS characters are sent.
const MAX_LINE = 20_000;

// An authorisation scheme word, as in `Bearer <token>`.
const SCHEME = /\b(bearer|basic|token|digest)\s+[A-Za-z0-9._~+/=-]{8,}/gi;

// A field named like a secret and its value, as in `password=...`, `"token": "..."`,
// `api-key: ...`, `password%3D...` or `\"password\":\"...\"` inside escaped JSON. A quoted value
// with no closing quote is redacted to the end of the line. An authorisation scheme word before
// the value is kept, so `Authorization: Bearer abc` loses only `abc`.
const SECRET_FIELD = new RegExp(
  String.raw`(\\?["']?[\w.-]{0,30}(?:pass(?:word|wd|phrase)?|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth(?:orization)?|cookie|session|credential|signature)[\w.-]{0,30}\\?["']?\s{0,5}(?:[:=]|%3[dD])\s{0,5}(?:(?:bearer|basic|token|digest)\s{1,5})?)` +
    String.raw`((?:\\"(?:[^"\\]|\\[^"])*(?:\\"|$))|(?:"(?:[^"\\]|\\.)*(?:"|$))|(?:'[^']*(?:'|$))|[^\s,;&}\]\\]+)`,
  'gi',
);

const PATTERNS: readonly [RegExp, string][] = [
  // A private key block, to its end or the end of the line.
  [
    /-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY-----|$)/g,
    REDACTED,
  ],
  // The password in a URL, as in https://user:password@host, up to the last @ before the path.
  [/([a-z][a-z0-9+.-]{0,30}:\/\/[^\s/:@]{1,200}:)[^\s/]+@/gi, `$1${REDACTED}@`],
  [SCHEME, `$1 ${REDACTED}`],
  // JSON Web Tokens.
  [/\beyJ[A-Za-z0-9_-]{1,2000}\.[A-Za-z0-9_-]{1,4000}\.[A-Za-z0-9_-]{0,4000}/g, REDACTED],
  // Well-known API key shapes, nightgoose's own Agent credential included.
  [
    /\b(?:(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9_-]{16,}|[sr]k_(?:live|test)_[A-Za-z0-9]{10,}|npm_[A-Za-z0-9]{36}|glpat-[A-Za-z0-9_-]{16,}|ngk_[A-Za-z0-9_-]{20,})/g,
    REDACTED,
  ],
];

// A long run that mixes upper case, lower case and digits looks like a key or token. UUIDs and
// hex hashes are lower case, so they stay; `/` is left out so request paths stay.
const LONG_RUN = /[A-Za-z0-9+_-]{32,}={0,2}/g;
const looksRandom = (s: string) => /\d/.test(s) && /[a-z]/.test(s) && /[A-Z]/.test(s);

// A run of 13 or more digits, perhaps in groups split by spaces or hyphens. Any 13 to 19 digits
// made of whole groups that pass the Luhn check are hidden, with a 3 or 4 digit group just after
// them (a security code), so neighbouring numbers cannot shield a card. Windows start and end on
// group edges, so a plain 19-digit timestamp or ID is only checked as a whole.
const DIGITS = /(?<!\d)\d(?:[ -]?\d){12,}(?!\d)/g;
const CARD = '[redacted number]';
function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}
// Where a card starting at digit group `i` ends, as an index into `parts`, or undefined.
function cardEnd(parts: readonly string[], i: number): number | undefined {
  // A card's first group has at least 4 digits, so a short number just before it stays.
  if (parts[i]!.length < 4) return undefined;
  let digits = '';
  for (let j = i; j < parts.length; j += 2) {
    digits += parts[j];
    if (digits.length > 19) return undefined;
    if (digits.length < 13 || !luhn(digits)) continue;
    const code = parts[j + 2];
    return code !== undefined && code.length >= 3 && code.length <= 4 ? j + 2 : j;
  }
  return undefined;
}
// One pass over the run, so a line full of cards stays quick.
function hideCards(run: string): string {
  // Even indices are digit groups, odd ones the separators between them.
  const parts = run.split(/([ -])/);
  let out = '';
  for (let i = 0; i < parts.length; i += 2) {
    const end = cardEnd(parts, i);
    if (end === undefined) out += parts[i]! + (parts[i + 1] ?? '');
    else {
      out += CARD + (parts[end + 1] ?? '');
      i = end;
    }
  }
  return out;
}

// An email address, in any script, with its @ written plainly or URL-encoded.
const EMAIL =
  /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+(?:@|%40)([\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63})+)/gu;
const plainEmail = (s: string) => s.replace(/%40/, '@').toLowerCase();

// A Sentry evidence line's `user.id`, which ends the line (source-sentry). Apps often use an
// email, phone number or name as the ID, so only an opaque ID is kept: letters, digits and
// `_.:|-`, but not 7 to 15 digits, perhaps split by `.` or `-`, which may be a phone number.
// Anything else is hidden, unless it is one of the Alert's key values.
// The last `user.id=`, as the message before it is the event's own text.
const USER_ID = /(?<=\suser\.id=)(?!.*\suser\.id=).+$/u;
const OPAQUE_ID = /^[A-Za-z0-9_.:|-]{1,100}$/;
const PHONE = /^[\d .()+-]*$/;
const keepUserId = (id: string, keyText: ReadonlySet<string>) =>
  keyText.has(id.toLowerCase()) ||
  (OPAQUE_ID.test(id) && !(PHONE.test(id) && /^\d{7,15}$/.test(id.replace(/\D/g, ''))));

// One line made safe to send: visible, secrets and card numbers removed, and the part of an
// email address before the @, and a user.id that is not an opaque ID, hidden unless it is one of
// the Alert's key values.
export function redact(
  line: string,
  keys: Readonly<Record<string, string>>,
  max = MAX_EXCERPT_CHARS,
): string {
  const keyText = new Set(Object.values(keys).map((v) => v.toLowerCase()));
  let s = visibleText(line, MAX_LINE);
  for (const [pattern, to] of PATTERNS) s = s.replace(pattern, to);
  s = s.replace(SECRET_FIELD, (field: string, name: string, value: string) => {
    if (value.startsWith(REDACTED.slice(0, -1))) return field;
    const q = value.startsWith('\\"')
      ? '\\"'
      : value[0] === '"' || value[0] === "'"
        ? value[0]
        : '';
    return `${name}${q}${REDACTED}${q}`;
  });
  s = s.replace(LONG_RUN, (run) => (looksRandom(run) ? REDACTED : run));
  s = s.replace(DIGITS, hideCards);
  s = s.replace(USER_ID, (id) => (keepUserId(id, keyText) ? id : '[hidden]'));
  s = s.replace(EMAIL, (email, domain: string) =>
    keyText.has(plainEmail(email)) ? email : `[hidden]@${domain}`,
  );
  return visibleText(s, max);
}

const WORD = /[\p{L}\p{N}]/u;

// Whether `text` holds `value` as a whole: not inside a longer word or number, so the key
// 192.0.2.1 does not match 192.0.2.10.
function mentions(text: string, value: string): boolean {
  const startsWord = WORD.test(value[0] ?? '');
  const endsWord = WORD.test(value.at(-1) ?? '');
  for (let i = text.indexOf(value); i !== -1; i = text.indexOf(value, i + 1)) {
    const before = text[i - 1] ?? '';
    const after = text[i + value.length] ?? '';
    if ((!startsWord || !WORD.test(before)) && (!endsWord || !WORD.test(after))) return true;
  }
  return false;
}

// Reads one evidence query's lines (newest first) once, and gives each Alert its Evidence
// Excerpts: the newest lines that mention every one of its key values, ignoring case, redacted.
// A blank key value matches every line. Lines blank once redacted are left out.
export function excerpter(
  lines: readonly string[],
): (keys: Readonly<Record<string, string>>) => string[] {
  const seen = lines.map((line) => ({ line, text: visibleText(line, MAX_LINE).toLowerCase() }));
  return (keys) => {
    const wanted = Object.values(keys)
      .filter((v) => v.trim() !== '')
      .map((v) => v.toLowerCase());
    const out: string[] = [];
    for (const { line, text } of seen) {
      if (out.length === MAX_EVIDENCE) break;
      if (!wanted.every((v) => mentions(text, v))) continue;
      const excerpt = redact(line, keys);
      if (excerpt.trim() !== '') out.push(excerpt);
    }
    return out;
  };
}

export const excerpts = (lines: readonly string[], keys: Readonly<Record<string, string>>) =>
  excerpter(lines)(keys);
