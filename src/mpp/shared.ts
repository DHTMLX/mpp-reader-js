// Helpers shared by the entity readers.

import type { Diagnostics } from "../diagnostics.js";
import { Failure, malformed, type Result } from "../error.js";
import type { Notes } from "../types.js";
import type { Container } from "./cfb.js";
import { copy } from "./scalars.js";

export interface ReadOptions {
  preserveUnknownFields: boolean;
  includeCustomFlags: boolean;
}

/**
 * An entity while it is assembled: every key is present, in declaration
 * order, and holds `undefined` when the value is absent. `Exclude` keeps the
 * mapping from being homomorphic, which would drop the `undefined` again.
 */
export type Draft<T> = { [K in Exclude<keyof T, never>]: T[K] | undefined };

/**
 * Finishes a draft: a new object with the same key order and every absent
 * (`undefined`) property left out, so absence is a missing key.
 */
export function compact<T extends object>(draft: Draft<T>): T {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(draft)) {
    if (value !== undefined) result[key] = value;
  }
  return result as T;
}

/** Reads an optional stream; damage to the container itself fails the read. */
export function optionalStream(container: Container, path: string): Uint8Array | undefined {
  const bytes = container.stream(path);
  if (bytes instanceof Failure) throw malformed(bytes.message, path);
  return bytes;
}

/** Undoes the legacy single-byte stream obfuscation, in place. */
export function decodeMask(bytes: Uint8Array, mask: number): Uint8Array {
  if (mask !== 0) {
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = bytes[index]! ^ mask;
  }
  return bytes;
}

export function notes(raw: Uint8Array | undefined): Notes | undefined {
  return raw && { raw: copy(raw) };
}

/** Narrows a `Result`, handing a failure's message to `recover`. */
export function orElse<T, U>(result: Result<T>, recover: (message: string) => U): T | U {
  return result instanceof Failure ? recover(result.message) : result;
}
