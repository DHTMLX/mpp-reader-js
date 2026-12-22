// mpp-reader-js/mpp: the MPP reader alone, for apps that read only `.mpp`
// files. It sends every input to the MPP reader, as Rust's per-format
// `formats::mpp` reader does, and bundles no XML code. Its minified size is
// capped by test/bundle.test.ts.

import { view, type Bytes, type ReadOptions } from "./api.js";
import { notAContainer } from "./error.js";
import * as mpp from "./mpp/index.js";
import type { Decoded, FormatId } from "./types.js";

export { ReadError, type ReadErrorCode } from "./error.js";
export type * from "./types.js";
export type { Bytes, ReadOptions } from "./api.js";

/**
 * Identifies an `.mpp` file, or returns `undefined` for anything else:
 * MS Project XML, any string, input no reader claims. Inspects only what is
 * needed and never throws.
 */
export function detect(input: Bytes | string): FormatId | undefined {
  if (typeof input === "string") return undefined;
  try {
    return mpp.detect(view(input));
  } catch {
    return undefined;
  }
}

/**
 * Decodes a whole `.mpp` file. Reads `.mpp` only: MS Project XML, as bytes
 * or as a string, is not a container and throws `not_a_container`; use
 * `mpp-reader-js` or `mpp-reader-js/mspdi` for XML.
 *
 * The input is not modified and the result shares no memory with it. A
 * record that cannot be decoded is skipped and reported in `diagnostics`;
 * only a file that cannot be read at all throws.
 *
 * @throws {ReadError} with a `code` of `not_a_container`,
 *   `unsupported_format`, `password_protected` or `malformed`.
 */
export function read(input: Bytes | string, options: ReadOptions = {}): Decoded {
  if (typeof input === "string") throw notAContainer();
  return mpp.read(view(input), {
    preserveUnknownFields: options.preserveUnknownFields ?? true,
    includeCustomFlags: options.includeCustomFlags ?? true,
    documentMetadata: options.documentMetadata ?? false,
  });
}
