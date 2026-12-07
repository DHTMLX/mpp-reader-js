// mpp-reader: decodes the binary content of a project-management file into
// plain JavaScript structures. Reading is the product; nothing here touches
// the file system, the network, or the host platform.

import { ReadError } from "./error.js";
import * as mpp from "./mpp/index.js";
import type { Decoded, FormatId } from "./types.js";

export { ReadError, type ReadErrorCode } from "./error.js";
export type * from "./types.js";

/** The bytes of a project file. A Node.js `Buffer` is a `Uint8Array`. */
export type Bytes = Uint8Array | ArrayBuffer;

export interface ReadOptions {
  /**
   * Keep extended fields that have no stable, format-neutral name, under
   * their format-native key (`"mpp14:0x0B4000A4"`), along with the
   * diagnostics that describe them. Default `true`.
   */
  preserveUnknownFields?: boolean;
  /** Include the shared `flag1` through `flag20` custom slots. Default `true`. */
  includeCustomFlags?: boolean;
  /**
   * Read title, subject, author, manager and company from the standard OLE
   * document properties, which take precedence over the values the project
   * stores itself. Default `false`.
   */
  documentMetadata?: boolean;
}

/**
 * Identifies the format of a file, or returns `undefined` for input no
 * reader claims. Inspects only what is needed and never throws.
 */
export function detect(bytes: Bytes): FormatId | undefined {
  try {
    return mpp.detect(view(bytes));
  } catch {
    return undefined;
  }
}

/**
 * Decodes a whole project file.
 *
 * The input is not modified and the result shares no memory with it. Reading
 * the same bytes twice gives equal output. A record that cannot be decoded is
 * skipped and reported in `diagnostics`; only a file that cannot be read at
 * all throws.
 *
 * @throws {ReadError} with a `code` of `not_a_container`,
 *   `unsupported_format`, `password_protected` or `malformed`.
 */
export function read(bytes: Bytes, options: ReadOptions = {}): Decoded {
  return mpp.read(view(bytes), {
    preserveUnknownFields: options.preserveUnknownFields ?? true,
    includeCustomFlags: options.includeCustomFlags ?? true,
    documentMetadata: options.documentMetadata ?? false,
  });
}

/**
 * `read` with the positional options of the WebAssembly binding, so the two
 * packages are interchangeable.
 */
export function readWithOptions(
  bytes: Bytes,
  preserveUnknownFields: boolean,
  includeCustomFlags?: boolean | null,
): Decoded {
  return read(bytes, { preserveUnknownFields, includeCustomFlags: includeCustomFlags ?? true });
}

/** A plain `Uint8Array` over the caller's bytes, whatever view they arrived in. */
function view(bytes: Bytes): Uint8Array {
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) {
    // A subclass such as `Buffer` redefines `slice`; re-wrap it.
    return bytes.constructor === Uint8Array
      ? bytes
      : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  throw new TypeError("expected a Uint8Array or an ArrayBuffer");
}
