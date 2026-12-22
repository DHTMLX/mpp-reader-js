// Rust's text semantics, which the reader follows rather than JavaScript's
// built-ins: `char::is_whitespace` is Unicode White_Space,
// so it holds U+0085 and not U+FEFF, unlike JavaScript's `trim`.

/** Unicode White_Space, Rust `char::is_whitespace`. */
const WHITESPACE = /^[\t\n\v\f\r \u{85}\u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}]$/u;
const LEADING = /^[\t\n\v\f\r \u{85}\u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}]+/u;
const TRAILING = /[\t\n\v\f\r \u{85}\u{a0}\u{1680}\u{2000}-\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}]+$/u;

export function isWhitespace(character: string): boolean {
  return WHITESPACE.test(character);
}

/** Rust `str::trim`. */
export function trim(text: string): string {
  return text.replace(LEADING, "").replace(TRAILING, "");
}

/** Rust `trim_start_matches([' ', '\t', '\r', '\n'])`: XML's own whitespace. */
export function trimXmlStart(text: string): string {
  let at = 0;
  while (at < text.length && isXmlSpace(text.charCodeAt(at))) at += 1;
  return at === 0 ? text : text.slice(at);
}

export function isXmlSpace(unit: number): boolean {
  return unit === 0x20 || unit === 0x09 || unit === 0x0d || unit === 0x0a;
}

/**
 * The number of bytes `text.slice(from, to)` takes in UTF-8. The reader's
 * text holds no unpaired surrogate, so each pair is one 4-byte character.
 */
export function utf8Length(text: string, from = 0, to = text.length): number {
  let length = 0;
  for (let at = from; at < to; at += 1) {
    const unit = text.charCodeAt(at);
    if (unit < 0x80) length += 1;
    else if (unit < 0x800) length += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff) {
      length += 4;
      at += 1;
    } else length += 3;
  }
  return length;
}

const encoder = new TextEncoder();

/** The UTF-8 bytes of `text`. */
export function utf8(text: string): Uint8Array {
  return encoder.encode(text);
}
