// Control characters XML 1.0 forbids, Rust `formats/mspdi/controls.rs`.
//
// XML 1.0 allows no C0 control character other than tab, line feed and
// carriage return, neither raw nor as a character reference (`&#x0B;`), and
// a conforming parser rejects the whole document on one. Before parsing, each
// such character, and each reference to one, is replaced with a space, so a
// file with one bad note still reads. The reader reports the replacements in
// one aggregated warning.
//
// Rust maps parser positions in the cleaned text back to the source; here
// element offsets come from the start-tag index over the source text
// (`positions.ts`), so only the first replacement's position is kept.

export interface Cleaned {
  /** The source text with forbidden control characters replaced. */
  text: string;
  /** How many characters and references were replaced. */
  replaced: number;
  /** The source text index (UTF-16 code units) of the first replacement. */
  first: number | undefined;
}

/** Whether XML 1.0 forbids the character `value` everywhere. */
function forbidden(value: number): boolean {
  return value < 0x20 && value !== 0x09 && value !== 0x0a && value !== 0x0d;
}

export function clean(text: string): Cleaned {
  const edits = findEdits(text);
  if (edits.length === 0) return { text, replaced: 0, first: undefined };
  const parts: string[] = [];
  let at = 0;
  for (const [start, end] of edits) {
    parts.push(text.slice(at, start), " ");
    at = end;
  }
  parts.push(text.slice(at));
  return { text: parts.join(""), replaced: edits.length, first: edits[0]![0] };
}

/**
 * The ranges to replace, in order. Raw control characters count everywhere;
 * references count outside comments, CDATA sections and processing
 * instructions, where `&#…;` is literal text. The scan looks only at ASCII,
 * so code-unit indices behave as Rust's byte indices.
 */
function findEdits(text: string): [number, number][] {
  const edits: [number, number][] = [];
  let literalUntil: string | undefined;
  let at = 0;
  while (at < text.length) {
    if (forbidden(text.charCodeAt(at))) {
      edits.push([at, at + 1]);
      at += 1;
      continue;
    }
    if (literalUntil !== undefined) {
      if (text.startsWith(literalUntil, at)) {
        at += literalUntil.length;
        literalUntil = undefined;
      } else at += 1;
      continue;
    }
    if (text.startsWith("<!--", at)) {
      literalUntil = "-->";
      at += 4;
    } else if (text.startsWith("<![CDATA[", at)) {
      literalUntil = "]]>";
      at += 9;
    } else if (text.startsWith("<?", at)) {
      literalUntil = "?>";
      at += 2;
    } else {
      const length = controlReference(text, at);
      if (length !== undefined) {
        edits.push([at, at + length]);
        at += length;
      } else at += 1;
    }
  }
  return edits;
}

/**
 * The length of a character reference at `at` that names a forbidden
 * control character.
 */
function controlReference(text: string, at: number): number | undefined {
  if (!text.startsWith("&#", at)) return undefined;
  const hex = text[at + 2] === "x";
  const start = at + (hex ? 3 : 2);
  // Eight digits hold any character; the bound keeps the scan linear.
  const semicolon = text.slice(start, start + 9).indexOf(";");
  if (semicolon <= 0) return undefined;
  const digits = text.slice(start, start + semicolon);
  if (!(hex ? /^[0-9a-fA-F]+$/ : /^[0-9]+$/).test(digits)) return undefined;
  return forbidden(parseInt(digits, hex ? 16 : 10)) ? (hex ? 3 : 2) + semicolon + 1 : undefined;
}
