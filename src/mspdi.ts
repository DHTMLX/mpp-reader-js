// mpp-reader-js/mspdi: the MS Project XML (MSPDI) reader alone, for apps
// that read only `.xml` files. It sends every input to the MSPDI reader, as
// Rust's per-format `formats::mspdi` reader does, and bundles no CFB
// container or MPP stream decoding.

import { view, type Bytes, type ReadOptions } from "./api.js";
import { notAContainer } from "./error.js";
import * as mspdi from "./mspdi/index.js";
import type { Decoded, FormatId } from "./types.js";

export { ReadError, type ReadErrorCode } from "./error.js";
export type * from "./types.js";
export type { Bytes, ReadOptions } from "./api.js";

/**
 * Identifies an MS Project XML file, given as bytes or as XML text, or
 * returns `undefined` for anything else, `.mpp` files included. Inspects
 * only what is needed and never throws.
 */
export function detect(input: Bytes | string): FormatId | undefined {
  try {
    if (typeof input === "string") return mspdi.isXmlText(input) ? mspdi.detect(input) : undefined;
    return mspdi.detect(view(input));
  } catch {
    return undefined;
  }
}

/**
 * Decodes a whole MS Project XML file, given as bytes or as a string. Reads
 * XML only: `.mpp` bytes throw `unsupported_format` with no `identity`,
 * and a string that is not XML throws `not_a_container`; use
 * `mpp-reader-js` or `mpp-reader-js/mpp` for `.mpp`.
 *
 * Reading needs `globalThis.DOMParser`, which browsers provide; in Node.js
 * or a web worker, set it from a DOM parser package such as
 * `@xmldom/xmldom`. `detect` needs none.
 *
 * @throws {ReadError} with a `code` of `not_a_container`,
 *   `unsupported_format` or `malformed`.
 * @throws {Error} when `globalThis.DOMParser` is not set.
 */
export function read(input: Bytes | string, options: ReadOptions = {}): Decoded {
  const resolved = {
    preserveUnknownFields: options.preserveUnknownFields ?? true,
    includeCustomFlags: options.includeCustomFlags ?? true,
    documentMetadata: options.documentMetadata ?? false,
  };
  if (typeof input === "string") {
    if (!mspdi.isXmlText(input)) throw notAContainer();
    return mspdi.read(input, resolved);
  }
  return mspdi.read(view(input), resolved);
}
