// What the three entry points share: the input type, the read options and
// the byte view. It imports neither reader, so each entry bundles only the
// reader it calls.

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
 * A plain `Uint8Array` over the caller's bytes, whatever view they arrived
 * in. Throws `TypeError` for anything that is not bytes; each entry handles
 * a string before it calls this.
 */
export function view(bytes: Bytes): Uint8Array {
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) {
    // A subclass such as `Buffer` redefines `slice`; re-wrap it.
    return bytes.constructor === Uint8Array
      ? bytes
      : new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  throw new TypeError("expected a Uint8Array or an ArrayBuffer");
}
