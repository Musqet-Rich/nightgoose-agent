// Thrown when a domain value is invalid. Messages never echo the offending value: it may be
// attacker-controlled text from a Source, and errors end up in logs.
export class DomainError extends Error {
  override name = 'DomainError';
}

// C0 and C1 controls, DEL, and the Unicode line and paragraph separators.
export const isControl = (c: number) =>
  c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;

// Zero-width and text-direction characters, which can make one name look like another.
export const isInvisible = (c: number) =>
  (c >= 0x200b && c <= 0x200f) ||
  (c >= 0x202a && c <= 0x202e) ||
  (c >= 0x2060 && c <= 0x2069) ||
  c === 0xfeff;

// Half of a UTF-16 surrogate pair on its own: not valid Unicode, and Postgres refuses it in JSON.
export const isLoneSurrogate = (c: number) => c >= 0xd800 && c <= 0xdfff;

// True when the text has a control character or half a surrogate pair.
function hasControl(value: string): boolean {
  for (const ch of value) {
    const c = ch.codePointAt(0) ?? 0;
    if (isControl(c) || isLoneSurrogate(c)) return true;
  }
  return false;
}

// A short, single-line, non-blank string, such as an ID or a name.
export function text(value: string, what: string, max = 200): string {
  if (value.trim() === '' || value.length > max || hasControl(value)) {
    throw new DomainError(`${what} must be 1 to ${max} characters on one line`);
  }
  return value;
}

// Someone's own words over several lines, such as a pasted question: trimmed, line endings made
// `\n`, line breaks and tabs kept, other controls refused. `max` is in UTF-16 units.
export function writing(value: string, what: string, max: number): string {
  const t = value.trim().replace(/\r\n?/g, '\n');
  const bad = Array.from(t).some((ch) => {
    const c = ch.codePointAt(0) ?? 0;
    return (isControl(c) && c !== 0x09 && c !== 0x0a) || isLoneSurrogate(c);
  });
  if (t === '' || t.length > max || bad) {
    throw new DomainError(`${what} must be 1 to ${max} characters of text`);
  }
  return t;
}

declare const brand: unique symbol;
export type Brand<T, B extends string> = T & { readonly [brand]: B };
