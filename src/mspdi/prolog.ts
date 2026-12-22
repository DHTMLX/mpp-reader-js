// Input decoding and MSPDI recognition, Rust `formats/mspdi/prolog.rs`.
//
// `detect` and `read` share `recognize`, which looks only at the start of
// the document: the byte order mark, the declared encoding, the prolog, and
// the root start tag. It runs before the tree is built, so a document that is
// not MSPDI is `unsupported_format` however broken it is further on, and a
// syntax error is `malformed` only once the root is known to be MSPDI.

import { unsupportedFormat, type ReadError } from "../error.js";
import { isWhitespace, isXmlSpace, trimXmlStart } from "./text.js";

/** The MSPDI namespace, declared on the root `Project` element. */
export const NAMESPACE = "http://schemas.microsoft.com/project";

/** The input decoded to text. */
export interface Source {
  /**
   * The document after its byte order mark, up to the first byte that does
   * not decode.
   */
  text: string;
  /**
   * The byte order mark length for UTF-8 input (a string counts as UTF-8),
   * so that a text position maps back to an input offset. `undefined` for
   * UTF-16 input, whose text is a transcoded copy.
   */
  bom: number | undefined;
  /**
   * Where decoding stopped: the input byte offset for UTF-8 input, or any
   * value for UTF-16 input. `undefined` when the whole input decoded.
   */
  invalidAt: number | undefined;
}

type Encoding = "utf-8" | "utf-16le" | "utf-16be";

function splitBom(bytes: Uint8Array): [Encoding, number] {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return ["utf-8", 3];
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return ["utf-16le", 2];
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return ["utf-16be", 2];
  return ["utf-8", 0];
}

function unit(bytes: Uint8Array, at: number, encoding: Encoding): number {
  return encoding === "utf-16be" ? (bytes[at]! << 8) | bytes[at + 1]! : bytes[at]! | (bytes[at + 1]! << 8);
}

/**
 * The XML predicate of the dispatch: after an optional byte order mark and
 * whitespace, the input starts with `<`.
 */
export function isXml(bytes: Uint8Array): boolean {
  const [encoding, start] = splitBom(bytes);
  if (encoding === "utf-8") {
    for (let at = start; at < bytes.length; at += 1) {
      if (!isXmlSpace(bytes[at]!)) return bytes[at] === 0x3c;
    }
    return false;
  }
  for (let at = start; at + 1 < bytes.length; at += 2) {
    const value = unit(bytes, at, encoding);
    if (!isXmlSpace(value)) return value === 0x3c;
  }
  return false;
}

/** The XML predicate for a string: after an optional U+FEFF and whitespace, `<`. */
export function isXmlText(text: string): boolean {
  return trimXmlStart(text.startsWith(BOM) ? text.slice(1) : text).startsWith("<");
}

const BOM = "\u{FEFF}";
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Decodes input bytes: UTF-8, or UTF-16 with its byte order mark. */
export function decode(bytes: Uint8Array): Source {
  // Empty input, including a view over a detached buffer (length 0, whose
  // `subarray` throws a TypeError), decodes to empty text.
  if (bytes.length === 0) return { text: "", bom: 0, invalidAt: undefined };
  const [encoding, bom] = splitBom(bytes);
  if (encoding === "utf-8") {
    const body = bytes.subarray(bom);
    try {
      return { text: UTF8.decode(body), bom, invalidAt: undefined };
    } catch {
      const valid = validUpTo(body);
      return { text: UTF8.decode(body.subarray(0, valid)), bom, invalidAt: bom + valid };
    }
  }
  const body = bytes.length - bom;
  const end = bytes.length - (body % 2);
  let invalidAt = body % 2 !== 0 ? bytes.length - 1 : undefined;
  const parts: string[] = [];
  let units: number[] = [];
  let decoded = 0;
  for (let at = bom; at < end; at += 2) {
    const value = unit(bytes, at, encoding);
    if (value >= 0xd800 && value <= 0xdfff) {
      const next = at + 2 < end ? unit(bytes, at + 2, encoding) : -1;
      if (value >= 0xdc00 || next < 0xdc00 || next > 0xdfff) {
        // Rust's `char::decode_utf16`: an unpaired surrogate ends decoding;
        // the offset is Rust's (the UTF-8 length decoded so far), unused.
        invalidAt = bom + decoded;
        break;
      }
      units.push(value, next);
      at += 2;
      decoded += 4;
    } else {
      units.push(value);
      decoded += value < 0x80 ? 1 : value < 0x800 ? 2 : 3;
    }
    if (units.length >= 8192) {
      parts.push(String.fromCharCode(...units));
      units = [];
    }
  }
  parts.push(String.fromCharCode(...units));
  return { text: parts.join(""), bom: undefined, invalidAt };
}

/**
 * A string, read as its UTF-8 encoding: a leading U+FEFF
 * is a 3-byte byte order mark, and an unpaired surrogate, which UTF-8 cannot
 * encode, reads as U+FFFD, as `TextEncoder` writes it.
 */
export function fromString(input: string): Source {
  const bom = input.startsWith(BOM) ? 3 : 0;
  const text = (bom === 0 ? input : input.slice(1)).replace(/[\u{D800}-\u{DFFF}]/gu, "\u{FFFD}");
  return { text, bom, invalidAt: undefined };
}

/** The length of the longest valid UTF-8 prefix, Rust's `Utf8Error::valid_up_to`. */
export function validUpTo(bytes: Uint8Array): number {
  let at = 0;
  while (at < bytes.length) {
    const first = bytes[at]!;
    if (first < 0x80) {
      at += 1;
      continue;
    }
    let width: number;
    let low = 0x80;
    let high = 0xbf;
    if (first >= 0xc2 && first <= 0xdf) width = 2;
    else if (first >= 0xe0 && first <= 0xef) {
      width = 3;
      if (first === 0xe0) low = 0xa0;
      else if (first === 0xed) high = 0x9f;
    } else if (first >= 0xf0 && first <= 0xf4) {
      width = 4;
      if (first === 0xf0) low = 0x90;
      else if (first === 0xf4) high = 0x8f;
    } else return at;
    if (at + width > bytes.length) return at;
    const second = bytes[at + 1]!;
    if (second < low || second > high) return at;
    for (let index = 2; index < width; index += 1) {
      const next = bytes[at + index]!;
      if (next < 0x80 || next > 0xbf) return at;
    }
    at += width;
  }
  return at;
}

/**
 * Recognizes an MSPDI document from its start.
 *
 * - A prolog or root start tag that cannot be read, or a `DOCTYPE`, is
 *   `unsupported_format` with no identity.
 * - A declared encoding other than UTF-8, UTF-16 or ASCII is
 *   `unsupported_format`. ASCII is read as UTF-8, of which it is a subset;
 *   the bytes must still be valid UTF-8.
 * - A root other than `Project` in the MSPDI namespace is
 *   `unsupported_format` naming the root.
 *
 * Returns the error rather than throwing it, so `detect` throws nothing.
 */
export function recognize(source: Source): ReadError | undefined {
  let rest = source.text;
  for (;;) {
    rest = trimXmlStart(rest);
    if (rest.startsWith("<?")) {
      const after = rest.slice(2);
      const end = after.indexOf("?>");
      if (end < 0) return unreadable();
      const error = checkDeclaration(after.slice(0, end));
      if (error) return error;
      rest = after.slice(end + 2);
    } else if (rest.startsWith("<!--")) {
      const after = rest.slice(4);
      const end = after.indexOf("-->");
      if (end < 0) return unreadable();
      rest = after.slice(end + 3);
    } else if (rest.startsWith("<!")) {
      // A DOCTYPE (or any other markup declaration) is not MSPDI.
      return unreadable();
    } else if (rest.startsWith("<")) {
      return root(rest.slice(1));
    } else {
      return unreadable();
    }
  }
}

function unreadable(): ReadError {
  return unsupportedFormat();
}

const ENCODINGS = new Set(["utf-8", "utf8", "utf-16", "utf-16le", "utf-16be", "us-ascii", "ascii"]);

/**
 * Checks the `encoding` pseudo-attribute of an `xml` declaration. Other
 * processing instructions pass.
 */
function checkDeclaration(instruction: string): ReadError | undefined {
  if (!instruction.startsWith("xml")) return undefined;
  const body = instruction.slice(3);
  if (body !== "" && !isXmlSpace(body.charCodeAt(0))) return undefined;
  let rest = body;
  for (;;) {
    const found = attribute(rest);
    if (!found) return undefined;
    const [name, value, after] = found;
    if (name === "encoding" && !ENCODINGS.has(asciiLowercase(value))) {
      return unsupportedFormat(`XML encoding ${value}`);
    }
    rest = after;
  }
}

function asciiLowercase(text: string): string {
  return text.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

/** Reads the root start tag after its `<` and checks its name and namespace. */
function root(after: string): ReadError | undefined {
  let nameEnd = -1;
  let index = 0;
  for (const character of after) {
    if (character === ">" || character === "/" || isWhitespace(character)) {
      nameEnd = index;
      break;
    }
    index += character.length;
  }
  if (nameEnd < 0) return unreadable();
  const qualified = after.slice(0, nameEnd);
  if (qualified === "" || /[<&"'=]/.test(qualified)) return unreadable();
  let rest = after.slice(nameEnd);
  let defaultNamespace: string | undefined;
  const prefixes: [string, string][] = [];
  for (;;) {
    const trimmed = trimXmlStart(rest);
    if (trimmed.startsWith(">") || trimmed.startsWith("/>")) break;
    const found = attribute(trimmed);
    if (!found) return unreadable();
    const [name, value, next] = found;
    if (name === "xmlns") defaultNamespace = value;
    else if (name.startsWith("xmlns:")) prefixes.push([name.slice(6), value]);
    rest = next;
  }
  const colon = qualified.indexOf(":");
  const prefix = colon < 0 ? undefined : qualified.slice(0, colon);
  const local = colon < 0 ? qualified : qualified.slice(colon + 1);
  const namespace =
    prefix === undefined
      ? defaultNamespace
      : prefixes.find(([candidate]) => candidate === prefix)?.[1];
  return local === "Project" && namespace === NAMESPACE ? undefined : unsupportedFormat(qualified);
}

/**
 * Splits one `name="value"` (or single-quoted) attribute off the start of
 * `text`, after optional whitespace. Returns the name, the raw value, and
 * the rest.
 */
function attribute(input: string): [string, string, string] | undefined {
  const text = trimXmlStart(input);
  const equals = text.indexOf("=");
  if (equals < 0) return undefined;
  let end = equals;
  while (end > 0 && isXmlSpace(text.charCodeAt(end - 1))) end -= 1;
  const name = text.slice(0, end);
  if (name === "") return undefined;
  for (const character of name) {
    if (isWhitespace(character) || "<>/\"'".includes(character)) return undefined;
  }
  const value = trimXmlStart(text.slice(equals + 1));
  const quote = value[0];
  if (quote !== '"' && quote !== "'") return undefined;
  const close = value.indexOf(quote, 1);
  if (close < 0) return undefined;
  return [name, value.slice(1, close), value.slice(close + 1)];
}
