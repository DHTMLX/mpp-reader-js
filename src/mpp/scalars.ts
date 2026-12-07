// Scalar decoding, `mpp-14.md` §4. Every reader takes a byte view and an
// offset into it, and returns `undefined` when the value does not fit.

import { fromProjectDays } from "../datetime.js";
import type { Cost, DateTime, Duration, Guid, Rate, Unit, Units, Value, Work } from "../types.js";

export function u16(bytes: Uint8Array, offset = 0): number | undefined {
  if (offset + 2 > bytes.length) return undefined;
  return bytes[offset]! | (bytes[offset + 1]! << 8);
}

export function i16(bytes: Uint8Array, offset = 0): number | undefined {
  const value = u16(bytes, offset);
  return value === undefined ? undefined : (value << 16) >> 16;
}

export function i32(bytes: Uint8Array, offset = 0): number | undefined {
  if (offset + 4 > bytes.length) return undefined;
  return (
    bytes[offset]! |
    (bytes[offset + 1]! << 8) |
    (bytes[offset + 2]! << 16) |
    (bytes[offset + 3]! << 24)
  );
}

export function u32(bytes: Uint8Array, offset = 0): number | undefined {
  const value = i32(bytes, offset);
  return value === undefined ? undefined : value >>> 0;
}

const scratch = new DataView(new ArrayBuffer(8));

export function f64(bytes: Uint8Array, offset = 0): number | undefined {
  if (offset + 8 > bytes.length) return undefined;
  for (let index = 0; index < 8; index += 1) scratch.setUint8(index, bytes[offset + index]!);
  return scratch.getFloat64(0, true);
}

/**
 * The stored bit pattern of a binary64, as `"0x7FF8000000000000"`. Read from
 * the bytes because a JavaScript number does not keep a NaN payload.
 */
function f64Bits(bytes: Uint8Array, offset: number): string {
  let hex = "";
  for (let index = 7; index >= 0; index -= 1) {
    hex += bytes[offset + index]!.toString(16).padStart(2, "0");
  }
  return `0x${hex.toUpperCase()}`;
}

// A non-finite binary64 cannot be a JSON number and has no derived value, so
// it is kept by its bit pattern alone (`api.md`, "Values").

export function work(bytes: Uint8Array, offset = 0): Work | undefined {
  const raw = f64(bytes, offset);
  if (raw === undefined) return undefined;
  return Number.isFinite(raw) ? { raw, hours: raw / 60_000 } : { raw_bits: f64Bits(bytes, offset) };
}

export function cost(bytes: Uint8Array, offset = 0): Cost | undefined {
  const raw = f64(bytes, offset);
  if (raw === undefined) return undefined;
  return Number.isFinite(raw) ? { raw, amount: raw / 100 } : { raw_bits: f64Bits(bytes, offset) };
}

export function units(bytes: Uint8Array, offset = 0): Units | undefined {
  const raw = f64(bytes, offset);
  if (raw === undefined) return undefined;
  return Number.isFinite(raw) ? { raw, percent: raw / 100 } : { raw_bits: f64Bits(bytes, offset) };
}

export function rate(bytes: Uint8Array, unit: Unit, offset = 0): Rate | undefined {
  const raw = f64(bytes, offset);
  if (raw === undefined) return undefined;
  return Number.isFinite(raw) ? { raw, unit } : { raw_bits: f64Bits(bytes, offset), unit };
}

export function numberValue(bytes: Uint8Array, offset = 0): Value | undefined {
  const raw = f64(bytes, offset);
  if (raw === undefined) return undefined;
  return Number.isFinite(raw)
    ? { type: "number", raw }
    : { type: "number", raw_bits: f64Bits(bytes, offset) };
}

/** Whether a binary64-backed value kept its number rather than a bit pattern. */
export function isFinite(value: { raw_bits?: string | undefined }): boolean {
  return value.raw_bits === undefined;
}

export function compactTimestamp(bytes: Uint8Array, offset = 0): DateTime | undefined {
  let tenths = u16(bytes, offset);
  const days = u16(bytes, offset + 2);
  if (tenths === undefined || days === undefined) return undefined;
  if (tenths === 0xffff) tenths = 0;
  if (days === 0 || days === 1 || days === 0xffff || (days < 100 && tenths % 10 !== 0)) {
    return undefined;
  }
  return fromProjectDays(days, tenths);
}

export function date(bytes: Uint8Array, offset = 0): DateTime | undefined {
  const days = u16(bytes, offset);
  return days === undefined || days === 0xffff ? undefined : fromProjectDays(days, 0);
}

// `ignoreBOM` keeps a leading U+FEFF as content instead of dropping it.
const UTF16 = new TextDecoder("utf-16le", { ignoreBOM: true });

/** UTF-16LE text up to the first NUL; an unpaired surrogate becomes U+FFFD. */
export function utf16(bytes: Uint8Array): string {
  const limit = bytes.length - (bytes.length % 2);
  let end = 0;
  while (end < limit && (bytes[end] !== 0 || bytes[end + 1] !== 0)) end += 2;
  return end === 0 ? "" : UTF16.decode(bytes.subarray(0, end));
}

/** UTF-16LE text of every whole code unit, NULs included. */
export function utf16All(bytes: Uint8Array): string {
  return UTF16.decode(bytes.subarray(0, bytes.length - (bytes.length % 2)));
}

const GUID_ORDER = [3, 2, 1, 0, -1, 5, 4, -1, 7, 6, -1, 8, 9, -1, 10, 11, 12, 13, 14, 15];

/** A stored GUID in canonical text form; the all-zero GUID is absent. */
export function guid(bytes: Uint8Array, offset = 0): Guid | undefined {
  if (offset + 16 > bytes.length) return undefined;
  let zero = true;
  let text = "";
  for (const index of GUID_ORDER) {
    if (index < 0) {
      text += "-";
      continue;
    }
    const byte = bytes[offset + index]!;
    if (byte !== 0) zero = false;
    text += byte.toString(16).padStart(2, "0");
  }
  return zero ? undefined : text;
}

const DURATION_UNITS: Readonly<Record<number, Unit>> = {
  3: "minutes",
  4: "elapsed_minutes",
  5: "hours",
  6: "elapsed_hours",
  7: "days",
  8: "elapsed_days",
  9: "weeks",
  10: "elapsed_weeks",
  11: "months",
  12: "elapsed_months",
  19: "percent",
  20: "elapsed_percent",
  21: "project_default",
};

/** Decodes a duration, honouring the `-1` absent sentinel of `mpp-14.md` §4.2. */
export function duration(raw: number, code: number): Duration | undefined {
  return raw === -1 ? undefined : durationValue(raw, code);
}

/**
 * Decodes a duration in a position where `-1` is an ordinary value rather
 * than an absence sentinel, such as relation lag (§10).
 */
export function durationValue(raw: number, code: number): Duration {
  const low = code & 0x1f;
  return {
    raw,
    unit: DURATION_UNITS[low] ?? { unknown: low },
    minutes: raw / 10,
    estimated: (code & 0x20) !== 0,
  };
}

/** Whether a duration's unit code was not recognized. */
export function hasUnknownUnit(value: Duration | undefined): boolean {
  return value !== undefined && typeof value.unit === "object";
}

const GENERAL_UNITS: Readonly<Record<number, Unit>> = {
  1: "minutes",
  2: "hours",
  0xffff: "hours",
  3: "days",
  4: "weeks",
  5: "months",
  6: "percent",
  7: "years",
  8: "elapsed_minutes",
  9: "elapsed_hours",
  10: "elapsed_days",
  11: "elapsed_weeks",
  12: "elapsed_months",
  13: "elapsed_years",
  14: "elapsed_percent",
};

/** The §4.4 general unit enumeration used by rates and work. */
export function generalUnit(code: number): Unit {
  const raw = code & 0xffff;
  return GENERAL_UNITS[raw] ?? { unknown: raw };
}

/** Copies bytes out of a stream buffer so the result owns its memory. */
export function copy(bytes: Uint8Array): Uint8Array {
  return bytes.slice();
}

export const EMPTY = new Uint8Array(0);
