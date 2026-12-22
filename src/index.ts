// mpp-reader: decodes the binary content of a project-management file into
// plain JavaScript structures. Reading is the product; nothing here touches
// the file system, the network, or the host platform.

import { view, type Bytes, type ReadOptions } from "./api.js";
import { notAContainer } from "./error.js";
import * as mpp from "./mpp/index.js";
import * as mspdi from "./mspdi/index.js";
import type { Decoded, FormatId } from "./types.js";

export { ReadError, type ReadErrorCode } from "./error.js";
export type * from "./types.js";
export type { Bytes, ReadOptions } from "./api.js";

/**
 * Identifies the format of a file, or returns `undefined` for input no
 * reader claims. Inspects only what is needed and never throws.
 *
 * Input that starts with `<` (after an optional byte order mark and
 * whitespace) is XML and goes to the MS Project XML reader; any other input
 * goes to the MPP reader. A string is XML text.
 */
export function detect(input: Bytes | string): FormatId | undefined {
  try {
    if (typeof input === "string") return mspdi.isXmlText(input) ? mspdi.detect(input) : undefined;
    const bytes = view(input);
    return mspdi.isXml(bytes) ? mspdi.detect(bytes) : mpp.detect(bytes);
  } catch {
    return undefined;
  }
}

/**
 * Decodes a whole project file: MPP bytes, or MS Project XML as bytes or
 * as a string.
 *
 * The input is not modified and the result shares no memory with it. Reading
 * the same bytes twice gives equal output. A record that cannot be decoded is
 * skipped and reported in `diagnostics`; only a file that cannot be read at
 * all throws.
 *
 * Reading XML needs `globalThis.DOMParser`, which browsers provide; in
 * Node.js or a web worker, set it from a DOM parser package such as
 * `@xmldom/xmldom`. MPP input and `detect` need none.
 *
 * @throws {ReadError} with a `code` of `not_a_container`,
 *   `unsupported_format`, `password_protected` or `malformed`.
 * @throws {Error} when the input is MS Project XML and
 *   `globalThis.DOMParser` is not set.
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
  const bytes = view(input);
  return mspdi.isXml(bytes) ? mspdi.read(bytes, resolved) : mpp.read(bytes, resolved);
}
