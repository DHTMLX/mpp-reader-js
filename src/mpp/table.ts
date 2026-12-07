// Fixed and variable table primitives, `mpp-14.md` §5.

import { Failure, type Result } from "../error.js";
import { i32, u16, u32 } from "./scalars.js";

const MAGIC = 0xfadf_adba;
const FIXED_HEADER = 16;
const VAR_HEADER = 24;
const VAR_ENTRY = 12;

/** The metadata rows that address the records of a fixed-data stream. */
export class FixedMeta {
  private constructor(
    private readonly bytes: Uint8Array,
    private readonly rowWidth: number,
    readonly declaredCount: number,
    /** The physical row count, which the declared count does not bound. */
    readonly rowCount: number,
  ) {}

  static parse(bytes: Uint8Array, rowWidth: number): Result<FixedMeta> {
    if (bytes.length < FIXED_HEADER || rowWidth === 0) {
      return new Failure("fixed metadata header is truncated");
    }
    if (u32(bytes, 0) !== MAGIC) return new Failure("fixed metadata magic is invalid");
    return new FixedMeta(
      bytes,
      rowWidth,
      u32(bytes, 8)!,
      Math.floor((bytes.length - FIXED_HEADER) / rowWidth),
    );
  }

  row(index: number): Uint8Array | undefined {
    if (index < 0 || index >= this.rowCount) return undefined;
    const start = FIXED_HEADER + index * this.rowWidth;
    return this.bytes.subarray(start, start + this.rowWidth);
  }

  /** The offset of a row's record within the data stream. */
  offset(index: number): number | undefined {
    const row = this.row(index);
    return row && u32(row, 4);
  }
}

/** The record a metadata row addresses, cut at the next row or at `maximum`. */
export function fixedRecord(
  data: Uint8Array,
  meta: FixedMeta,
  index: number,
  maximum: number,
): Uint8Array | undefined {
  const start = meta.offset(index);
  if (start === undefined || start > data.length) return undefined;
  const next = meta.offset(index + 1) ?? data.length;
  const extent = next > start ? next - start : maximum;
  const end = Math.min(start + Math.min(extent, maximum), data.length);
  return data.subarray(start, end);
}

/** A variable payload that is addressed but does not fit its data stream. */
export class Truncated {
  constructor(readonly offset: number) {}
}

/** The index of variable payloads by owner and payload type. */
export class VarMeta {
  private constructor(
    private readonly entries: Map<number, Map<number, number>>,
    readonly declaredSize: number,
    readonly declaredCount: number,
  ) {}

  static parse(bytes: Uint8Array): Result<VarMeta> {
    if (bytes.length < VAR_HEADER) return new Failure("variable metadata header is truncated");
    const magic = u32(bytes, 0)!;
    if (magic !== 0 && magic !== MAGIC) return new Failure("variable metadata magic is invalid");
    const declaredCount = u32(bytes, 8)!;
    const declaredSize = u32(bytes, 20)!;
    // The declared count cannot drive the loop past the physical stream.
    const count = Math.min(declaredCount, Math.floor((bytes.length - VAR_HEADER) / VAR_ENTRY));
    const entries = new Map<number, Map<number, number>>();
    for (let index = 0; index < count; index += 1) {
      const at = VAR_HEADER + index * VAR_ENTRY;
      const owner = i32(bytes, at)!;
      let keys = entries.get(owner);
      if (!keys) entries.set(owner, (keys = new Map()));
      // A repeated (owner, key) keeps the last entry.
      keys.set(u16(bytes, at + 8)!, u32(bytes, at + 4)!);
    }
    return new VarMeta(entries, declaredSize, declaredCount);
  }

  /** The payload, `undefined` when absent or truncated. */
  payload(data: Uint8Array, owner: number, key: number): Uint8Array | undefined {
    const state = this.payloadState(data, owner, key);
    return state instanceof Truncated ? undefined : state;
  }

  payloadState(data: Uint8Array, owner: number, key: number): Uint8Array | undefined | Truncated {
    const offset = this.entries.get(owner)?.get(key);
    if (offset === undefined) return undefined;
    const length = u32(data, offset);
    if (length === undefined) return new Truncated(offset);
    const start = offset + 4;
    if (start + length > data.length) return new Truncated(offset);
    return data.subarray(start, start + length);
  }

  /** The distinct payload types stored for one owner, in ascending order. */
  keys(owner: number): number[] {
    const keys = this.entries.get(owner);
    return keys ? [...keys.keys()].sort((a, b) => a - b) : [];
  }

  containsOwner(owner: number): boolean {
    return this.entries.has(owner);
  }
}
