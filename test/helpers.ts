import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { Diagnostics } from "../src/diagnostics.js";
import { Failure, type Result } from "../src/error.js";
import type { Container } from "../src/mpp/cfb.js";

const FIXTURES = new URL("../fixtures/mpp14/", import.meta.url);
const GOLDENS = new URL("./golden/", import.meta.url);

/** Fixture names without the extension, such as `01_manual_basic`. */
export const FIXTURE_NAMES: string[] = readdirSync(fileURLToPath(FIXTURES))
  .filter((file) => file.endsWith(".mpp"))
  .map((file) => file.replace(/\.mpp$/, ""))
  .sort();

export function fixture(name: string): Uint8Array {
  return new Uint8Array(readFileSync(new URL(`${name}.mpp`, FIXTURES)));
}

/** The Rust CLI output for a fixture, keyed by option combination. */
export function golden(name: string): Record<string, any> {
  return JSON.parse(gunzipSync(readFileSync(new URL(`${name}.json.gz`, GOLDENS))).toString("utf8"));
}

/**
 * The JSON text of a decoded value with byte arrays written as number
 * arrays, which is how the Rust reference serializes them. Comparing text
 * also compares key order.
 */
export function toJson(value: unknown): string {
  return JSON.stringify(value, (_, item) => (item instanceof Uint8Array ? [...item] : item));
}

// --- Byte builders ---------------------------------------------------------

export function u16le(value: number): Uint8Array {
  return Uint8Array.of(value & 0xff, (value >>> 8) & 0xff);
}

export function u32le(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value >>> 0, true);
  return bytes;
}

export function f64le(value: number): Uint8Array {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setFloat64(0, value, true);
  return bytes;
}

export function concat(...parts: ArrayLike<number>[]): Uint8Array {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    result.set(part, at);
    at += part.length;
  }
  return result;
}

export function zeros(length: number): Uint8Array {
  return new Uint8Array(length);
}

/** Copies `source` into `target` at `offset` and returns `target`. */
export function put(target: Uint8Array, offset: number, source: ArrayLike<number>): Uint8Array {
  target.set(source, offset);
  return target;
}

/** `bytes`, zero-padded or cut to `length`. */
export function resize(bytes: Uint8Array, length: number): Uint8Array {
  return put(new Uint8Array(length), 0, bytes.subarray(0, length));
}

/** NUL-terminated UTF-16LE. */
export function utf16z(text: string): Uint8Array {
  const bytes = new Uint8Array((text.length + 1) * 2);
  for (let index = 0; index < text.length; index += 1) {
    bytes.set(u16le(text.charCodeAt(index)), index * 2);
  }
  return bytes;
}

export const nextMultipleOfFour = (value: number): number => Math.ceil(value / 4) * 4;

// --- Table streams ---------------------------------------------------------

export const MAGIC = 0xfadf_adba;

/** A `FixedMeta` stream: one row per entry, addressing `offset` in the data. */
export function fixedMeta(
  rows: readonly { flags?: number; offset: number }[],
  width: number,
): Uint8Array {
  const bytes = new Uint8Array(16 + rows.length * width);
  put(bytes, 0, u32le(MAGIC));
  put(bytes, 8, u32le(rows.length));
  for (const [index, row] of rows.entries()) {
    const at = 16 + index * width;
    bytes[at] = row.flags ?? 0;
    put(bytes, at + 4, u32le(row.offset));
  }
  return bytes;
}

/** `VarMeta` and `Var2Data` streams holding the given payloads. */
export function variableStreams(
  payloads: readonly { owner: number; key: number; payload: Uint8Array }[],
): { meta: Uint8Array; data: Uint8Array } {
  let data: Uint8Array = new Uint8Array(0);
  let meta: Uint8Array = put(new Uint8Array(24), 8, u32le(payloads.length));
  for (const { owner, key, payload } of payloads) {
    meta = concat(meta, u32le(owner), u32le(data.length), u16le(key), zeros(2));
    data = concat(data, u32le(payload.length), payload);
  }
  return { meta, data };
}

/** A property bag (`Props` stream) holding the given `[key, value]` entries. */
export function propertyBag(entries: readonly (readonly [number, Uint8Array])[]): Uint8Array {
  return concat(
    zeros(16),
    ...entries.map(([key, value]) =>
      concat(u32le(value.length), u32le(key), zeros(4), value, zeros(value.length & 1)),
    ),
  );
}

/** An in-memory container; `failing` names a stream that cannot be read. */
export class MemoryContainer implements Container {
  failing: string | undefined;

  constructor(readonly streams: Map<string, Uint8Array> = new Map()) {}

  stream(path: string): Result<Uint8Array | undefined> {
    if (path === this.failing) return new Failure("broken sector chain");
    // A real container hands out a fresh copy on every read.
    return this.streams.get(path)?.slice();
  }

  clone(): MemoryContainer {
    return new MemoryContainer(
      new Map([...this.streams].map(([path, bytes]) => [path, bytes.slice()])),
    );
  }
}

/** A real container with some streams replaced, removed or made unreadable. */
export class Overlay implements Container {
  constructor(
    private readonly inner: Container,
    private readonly overrides: Map<string, Uint8Array | undefined | Failure>,
  ) {}

  stream(path: string): Result<Uint8Array | undefined> {
    if (!this.overrides.has(path)) return this.inner.stream(path);
    const replacement = this.overrides.get(path);
    return replacement instanceof Uint8Array ? replacement.slice() : replacement;
  }
}

export { Diagnostics };
