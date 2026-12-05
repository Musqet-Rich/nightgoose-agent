// Rule names, paths and Source errors are printed; control, bidi and zero-width characters are
// escaped so none can pose as a new line (such as a CI workflow command) or hide text.
export function printable(text: string): string {
  let out = '';
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    const control = c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029;
    const invisible = (c >= 0x200b && c <= 0x200f) || (c >= 0x202a && c <= 0x202e);
    out +=
      control || invisible || (c >= 0x2060 && c <= 0x2069) || c === 0xfeff
        ? `\\u{${c.toString(16)}}`
        : ch;
  }
  return out;
}
