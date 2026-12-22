// Positions in the source text, Rust `formats/mspdi/mod.rs` (`too_deep`,
// `position`), and the start-tag offset index.
//
// A `DOMParser` gives no node positions, so a diagnostic's input offset comes
// from one scan of the source text with the tag grammar of the depth scan: the
// k-th start tag found is the k-th element in document order. The scan builds
// no tree and judges no validity. Indices into the text are UTF-16 code units;
// offsets reported to the caller are UTF-8 bytes.

import { utf8Length } from "./text.js";

/**
 * Calls `visit` with the index of every start tag, in order, with its
 * nesting depth after it opened, until `visit` returns `true`. Comments,
 * CDATA sections, processing instructions and declarations are skipped, and
 * quoted attribute values may hold `>`. Stops at a start tag that does not
 * end. Returns the index `visit` stopped at.
 */
function scanTags(text: string, visit: (start: number, depth: number, empty: boolean) => boolean): number | undefined {
  const after = (from: number, end: string): number => {
    const index = text.indexOf(end, from);
    return index < 0 ? text.length : index + end.length;
  };
  let depth = 0;
  let at = 0;
  for (;;) {
    const start = text.indexOf("<", at);
    if (start < 0) return undefined;
    if (text.startsWith("<!--", start)) at = after(start + 4, "-->");
    else if (text.startsWith("<![CDATA[", start)) at = after(start + 9, "]]>");
    else if (text.startsWith("<?", start)) at = after(start + 2, "?>");
    else if (text.startsWith("<!", start)) at = after(start + 2, ">");
    else if (text.startsWith("</", start)) {
      depth = Math.max(depth - 1, 0);
      at = after(start + 2, ">");
    } else {
      let quote: number | undefined;
      let end = start + 1;
      for (; end < text.length; end += 1) {
        const unit = text.charCodeAt(end);
        if (quote !== undefined) {
          if (unit === quote) quote = undefined;
        } else if (unit === 0x22 || unit === 0x27) quote = unit;
        else if (unit === 0x3e) break;
      }
      if (end >= text.length) return undefined;
      const empty = text.charCodeAt(end - 1) === 0x2f;
      if (!empty) depth += 1;
      if (visit(start, depth, empty)) return start;
      at = end + 1;
    }
  }
}

/** The index of the first start tag nested deeper than `limit`. */
export function tooDeep(text: string, limit: number): number | undefined {
  return scanTags(text, (_, depth, empty) => !empty && depth > limit);
}

/** The 1-based line and character column of index `offset` in `text`. */
export function position(text: string, offset: number): [number, number] {
  const before = text.slice(0, Math.min(offset, text.length));
  let line = 1;
  let lineStart = 0;
  for (let index = before.indexOf("\n"); index >= 0; index = before.indexOf("\n", index + 1)) {
    line += 1;
    lineStart = index + 1;
  }
  let column = 1;
  // Rust counts characters; a surrogate pair is one.
  for (let index = lineStart; index < before.length; index += 1) {
    const unit = before.charCodeAt(index);
    if (unit < 0xdc00 || unit > 0xdfff) column += 1;
  }
  return [line, column];
}

/** The UTF-8 byte offset of every start tag of `text`, in document order. */
export function startTagOffsets(text: string): number[] {
  const offsets: number[] = [];
  let index = 0;
  let bytes = 0;
  scanTags(text, (start) => {
    bytes += utf8Length(text, index, start);
    index = start;
    offsets.push(bytes);
    return false;
  });
  return offsets;
}
