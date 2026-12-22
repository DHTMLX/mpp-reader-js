// MSPDI text values converted to the domain's raw units, Rust
// `formats/mspdi/scalars.rs`.
//
// - Dates are `xs:dateTime` civil values; a time zone suffix is ignored,
//   because the domain has none.
// - Durations and work are ISO 8601 durations (`PT8H0M0S`). A duration
//   becomes tenths of a minute, work thousandths of a minute.
// - Duration and lag format codes are the MPP duration unit codes, `+32`
//   for estimated (`DurationFormat` 7 = days, 39 = estimated days), so the
//   MPP decoder is reused.
// - Units are decimal fractions (`0.50`), scaled by 10000.
// - Costs are hundredths of a currency unit, as the domain stores them.
// - Rates are currency per hour, and rate format codes are the MPP rate unit
//   codes (2 = hours, 8 = flat).
//
// Numbers follow Rust's grammars, not JavaScript's:
// `Number("")` is 0 and `Number("0x10")` is 16, where Rust reads neither.

import type { Cost, DateTime, Duration, Guid, Rate, Units, Work } from "../types.js";
import { durationValue, rateUnit } from "../mpp/scalars.js";
import { trim } from "./text.js";

/** Duration unit code 7, days: the unit of a duration that has no format element. */
export const DAYS = 7;

const I64_MIN = BigInt("-9223372036854775808");
const I64_MAX = BigInt("9223372036854775807");

/** Rust `i64` parsing of the trimmed text: an optional sign and digits, in range. */
export function integer(text: string): number | undefined {
  const value = trim(text);
  if (!/^[+-]?[0-9]+$/.test(value)) return undefined;
  const big = BigInt(value);
  return big < I64_MIN || big > I64_MAX ? undefined : Number(big);
}

/** An integer that fits `[min, max]`, as Rust's `try_from` after `integer`. */
export function bounded(text: string, min: number, max: number): number | undefined {
  const value = integer(text);
  return value !== undefined && value >= min && value <= max ? value : undefined;
}

export const i32 = (text: string): number | undefined => bounded(text, -0x8000_0000, 0x7fff_ffff);

/** Rust's `f64` grammar, without trimming; `inf` and `nan` read as non-finite. */
function float(text: string): number | undefined {
  if (/^[+-]?(inf|infinity|nan)$/i.test(text)) return text.startsWith("-") ? -Infinity : Infinity;
  if (!/^[+-]?([0-9]+(?:\.[0-9]*)?|\.[0-9]+)([eE][+-]?[0-9]+)?$/.test(text)) return undefined;
  return Number(text);
}

/** A finite number, Rust's `f64` parse of the trimmed text. */
export function number(text: string): number | undefined {
  const value = float(trim(text));
  return value !== undefined && Number.isFinite(value) ? value : undefined;
}

/** `0`/`1`, as Project writes booleans, or `false`/`true`. */
export function boolean(text: string): boolean | undefined {
  switch (trim(text)) {
    case "1":
    case "true":
      return true;
    case "0":
    case "false":
      return false;
    default:
      return undefined;
  }
}

/**
 * `YYYY-MM-DDTHH:MM:SS`, with optional fractional seconds and time zone, or
 * a date alone (midnight).
 */
export function dateTime(input: string): DateTime | undefined {
  const text = trim(input);
  const t = text.indexOf("T");
  const date = t < 0 ? text : text.slice(0, t);
  const time = t < 0 ? undefined : text.slice(t + 1);
  const parts = splitn(date, "-", 3);
  if (parts.length < 3) return undefined;
  const year = digits(parts[0]!, 4);
  const month = digits(parts[1]!, 2);
  const day = digits(parts[2]!, 2);
  if (year === undefined || month === undefined || day === undefined) return undefined;
  if (month < 1 || month > 12 || day === 0 || day > daysInMonth(year, month)) return undefined;
  let seconds = 0;
  if (time !== undefined) {
    const clock = time.replace(/Z+$/, "").split(/[+-]/)[0]!;
    const tenths = timeTenths(clock);
    if (tenths === undefined || tenths >= 14_400) return undefined;
    const value = timeSeconds(clock);
    if (value === undefined) return undefined;
    seconds = value;
  }
  const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
  const clock = `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
  return `${pad(year, 4)}-${pad(month)}-${pad(day)}T${clock}`;
}

/**
 * A time of day `HH:MM:SS` in tenths of a minute since midnight. `24:00:00`
 * is accepted as the end of the day.
 */
export function timeTenths(text: string): number | undefined {
  const seconds = timeSeconds(text);
  return seconds !== undefined && seconds <= 86_400 ? Math.floor(seconds / 6) : undefined;
}

function timeSeconds(text: string): number | undefined {
  const parts = splitn(trim(text), ":", 3);
  if (parts.length < 2) return undefined;
  const hour = digits(parts[0]!, 2);
  const minute = digits(parts[1]!, 2);
  if (hour === undefined || minute === undefined) return undefined;
  let second = 0;
  if (parts[2] !== undefined) {
    // Rust's `u32` parse of the whole seconds: an optional `+` and digits.
    const whole = parts[2].split(".")[0]!;
    if (!/^\+?[0-9]+$/.test(whole)) return undefined;
    second = Number(whole);
  }
  if (hour > 24 || minute > 59 || second > 59 || (hour === 24 && (minute !== 0 || second !== 0))) {
    return undefined;
  }
  return hour * 3600 + minute * 60 + second;
}

/** Rust `splitn`: at most `limit` parts, the last holding the rest. */
function splitn(text: string, separator: string, limit: number): string[] {
  const parts: string[] = [];
  let rest = text;
  while (parts.length < limit - 1) {
    const index = rest.indexOf(separator);
    if (index < 0) break;
    parts.push(rest.slice(0, index));
    rest = rest.slice(index + separator.length);
  }
  parts.push(rest);
  return parts;
}

function digits(text: string, width: number): number | undefined {
  return text.length === width && /^[0-9]+$/.test(text) ? Number(text) : undefined;
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/**
 * An ISO 8601 duration (`PT8H30M0S`, `-PT1H`, `P2DT4H`) in minutes. A day
 * is 24 hours. Years and months have no fixed length and are rejected.
 */
export function isoMinutes(input: string): number | undefined {
  let text = trim(input);
  const negative = text.startsWith("-");
  if (negative) text = text.slice(1);
  if (!text.startsWith("P")) return undefined;
  text = text.slice(1);
  const t = text.indexOf("T");
  const date = t < 0 ? text : text.slice(0, t);
  const time = t < 0 ? "" : text.slice(t + 1);
  let minutes = 0;
  let seen = false;
  for (const [part, designators] of [
    [date, [["D", 1_440]]],
    [time, [["H", 60], ["M", 1], ["S", 1 / 60]]],
  ] as const) {
    let rest: string = part;
    for (const [designator, scale] of designators) {
      const position = rest.indexOf(designator);
      if (position < 0) continue;
      const value = float(rest.slice(0, position));
      if (value === undefined || !Number.isFinite(value) || value < 0) return undefined;
      minutes += value * scale;
      rest = rest.slice(position + 1);
      seen = true;
    }
    if (rest !== "") return undefined;
  }
  // Finite parts can still add up to infinity.
  if (!seen || !Number.isFinite(minutes)) return undefined;
  return negative ? -minutes : minutes;
}

/** Rust `f64::round` (half away from zero) and the saturating `as i64` cast. */
function roundToInteger(value: number): number {
  if (Number.isNaN(value)) return 0;
  const rounded = Math.sign(value) * Math.round(Math.abs(value));
  return Math.min(Math.max(rounded, -9.223372036854776e18), 9.223372036854776e18) + 0;
}

/** A duration element with its format code: tenths of a minute. */
export function duration(text: string, code: number): Duration | undefined {
  const minutes = isoMinutes(text);
  return minutes === undefined ? undefined : durationValue(roundToInteger(minutes * 10), code);
}

/**
 * A duration stored as an integer count of tenths of a minute (`LinkLag`,
 * `LevelingDelay`, `Delay`).
 */
export function tenths(text: string, code: number): Duration | undefined {
  const raw = integer(text);
  return raw === undefined ? undefined : durationValue(raw, code);
}

/** `undefined` when a finite number overflows in the domain's scale. */
function scaled(value: number | undefined, factor: number): number | undefined {
  const raw = value === undefined ? undefined : value * factor;
  return Number.isFinite(raw) ? raw : undefined;
}

export function work(text: string): Work | undefined {
  const raw = scaled(isoMinutes(text), 1_000);
  return raw === undefined ? undefined : { raw, hours: raw / 60_000 };
}

export function cost(text: string): Cost | undefined {
  const raw = number(text);
  return raw === undefined ? undefined : { raw, amount: raw / 100 };
}

export function units(text: string): Units | undefined {
  const raw = scaled(number(text), 10_000);
  return raw === undefined ? undefined : { raw, percent: raw / 100 };
}

export function rate(text: string, code: number): Rate | undefined {
  const raw = number(text);
  return raw === undefined ? undefined : { raw, unit: rateUnit(code) };
}

/** A format code element (`DurationFormat`, `LagFormat`, `StandardRateFormat`). */
export function code(text: string): number | undefined {
  return bounded(text, -0x8000, 0x7fff);
}

/**
 * A GUID in its textual form, braces optional, in canonical lowercase form
 * with the bytes in textual order.
 */
export function guid(input: string): Guid | undefined {
  const text = trim(input).replace(/^\{+/, "").replace(/\}+$/, "");
  // Rust measures the groups in UTF-8 bytes; any non-ASCII text fails later.
  if (!/^[\x00-\x7f]*$/.test(text)) return undefined;
  const groups = text.split("-");
  if (groups.map((group) => group.length).join() !== "8,4,4,4,12") return undefined;
  const hex = groups.join("");
  const bytes: string[] = [];
  for (let index = 0; index < 16; index += 1) {
    // Rust's `u8::from_str_radix`, which takes a leading `+`.
    const pair = hex.slice(index * 2, index * 2 + 2);
    if (!/^(\+[0-9a-fA-F]|[0-9a-fA-F]{2})$/.test(pair)) return undefined;
    bytes.push(parseInt(pair, 16).toString(16).padStart(2, "0"));
  }
  const at = (from: number, to: number): string => bytes.slice(from, to).join("");
  return `${at(0, 4)}-${at(4, 6)}-${at(6, 8)}-${at(8, 10)}-${at(10, 16)}`;
}
