// Field access shared by every entity that is described by a runtime field map.
//
// The reader resolves a mapped field to bytes in the primary fixed record, the
// secondary fixed record, or a `Var2Data` payload, and decodes it according to
// the descriptor's data type. Nothing here is entity-specific beyond the
// `Entity` value it carries for diagnostics.

import type { Diagnostics } from "../diagnostics.js";
import type {
  Cost,
  DateTime,
  Duration,
  Extended,
  FieldKey,
  Rate,
  Units,
  Value,
  Work,
} from "../types.js";
import type { Entity, Field, FieldMap } from "./fieldmap.js";
import * as scalars from "./scalars.js";
import { Truncated, type VarMeta } from "./table.js";

/** Duration unit code 7, days, used when a duration field has no unit field. */
const DEFAULT_DURATION_UNIT = 7;

/** The message for a NaN or infinity, which no property carries. */
export const NON_FINITE = "non-finite number dropped; the value is left absent";

const NUMBER_TYPES = new Set(["NUMERIC", "WORK", "CURRENCY", "UNITS", "RATE"]);

export interface RowBytes {
  primary: Uint8Array;
  secondary: Uint8Array | undefined;
  primaryMeta: Uint8Array;
  secondaryMeta: Uint8Array | undefined;
  primaryOffset: number | undefined;
  secondaryOffset: number | undefined;
}

const SHORT_TYPES = new Set([
  "SHORT",
  "CONSTRAINT",
  "PERCENTAGE",
  "PRIORITY",
  "TASK_TYPE",
  "TIME_UNITS",
  "ACCRUE",
  "EARNED_VALUE_METHOD",
  "RATE_UNITS",
  "WORK_UNITS",
  "WORKGROUP",
  "BOOKING_TYPE",
  "RESOURCE_REQUEST_TYPE",
]);

export class FieldReader {
  constructor(
    private readonly map: FieldMap,
    private readonly entity: Entity,
    private readonly row: RowBytes,
    private readonly varMeta: VarMeta,
    private readonly varData: Uint8Array,
    private readonly owner: number,
  ) {}

  /**
   * A reader bound to `owner`, the identity used for variable-data lookups
   * and diagnostics, once that identity has been decoded.
   */
  withOwner(owner: number): FieldReader {
    return new FieldReader(this.map, this.entity, this.row, this.varMeta, this.varData, owner);
  }

  get primaryMeta(): Uint8Array {
    return this.row.primaryMeta;
  }

  get secondaryMeta(): Uint8Array | undefined {
    return this.row.secondaryMeta;
  }

  /**
   * The primary-metadata bit of field `id`, at `fallback` when the file
   * stores no field map. The bitmap follows the row's eight-byte header.
   */
  metaBit(id: number, fallback: number): boolean | undefined {
    const position = this.map.position(id) ?? fallback;
    const byte = this.row.primaryMeta[8 + (position >> 3)];
    return byte === undefined ? undefined : (byte & (1 << (position & 7))) !== 0;
  }

  get fields(): readonly Field[] {
    return this.map.fields;
  }

  fieldKey(name: string): FieldKey | undefined {
    return this.map.get(name)?.key;
  }

  /** Whether a field's storage can be reached, whatever its value. */
  isReadable(name: string): boolean {
    const field = this.map.get(name);
    if (!field) return false;
    if (field.block < 0) {
      return !(this.varMeta.payloadState(this.varData, this.owner, field.at) instanceof Truncated);
    }
    const record = field.block === 0 ? this.row.primary : this.row.secondary;
    return record !== undefined && field.at + field.width <= record.length;
  }

  /**
   * Reports every mapped field this row cannot supply (§19): a field outside its record loses data and is not silently
   * treated as absent.
   */
  reportInvalidFields(diagnostics: Diagnostics): void {
    const { storage, label } = this.entity;
    for (const field of this.map.fields) {
      let stream: string;
      let offset: number | undefined;
      let message: string;
      if (field.block < 0) {
        const state = this.varMeta.payloadState(this.varData, this.owner, field.at);
        if (!(state instanceof Truncated)) continue;
        stream = `${storage}/Var2Data`;
        offset = state.offset;
        message = `mapped ${label} field points to a truncated variable payload`;
      } else {
        const primary = field.block === 0;
        const record = primary ? this.row.primary : this.row.secondary;
        if (!record || field.at + field.width <= record.length) continue;
        const base = primary ? this.row.primaryOffset : this.row.secondaryOffset;
        stream = `${storage}/${primary ? "FixedData" : "Fixed2Data"}`;
        offset = base === undefined ? undefined : base + field.at;
        message = `mapped ${label} field exceeds its fixed record`;
      }
      diagnostics.push({
        severity: "error",
        code: "record_truncated",
        stream,
        offset,
        entity: this.entity.reference(this.owner),
        field: field.key,
        message,
      });
    }
  }

  /**
   * Reports every mapped number that `scalars.f64` drops because it is not
   * finite. Runs for every decoded row, null placeholders included.
   */
  reportNonFinite(diagnostics: Diagnostics): void {
    for (const field of this.map.fields) {
      if (!NUMBER_TYPES.has(field.dataType)) continue;
      const bytes = this.fieldBytes(field);
      if (!bytes || !scalars.isNonFinite(bytes)) continue;
      diagnostics.push({
        severity: "warning",
        code: "unknown_value",
        stream: this.entity.storage,
        entity: this.entity.reference(this.owner),
        field: field.key,
        message: NON_FINITE,
      });
    }
  }

  bytes(name: string): Uint8Array | undefined {
    const field = this.map.get(name);
    return field && this.fieldBytes(field);
  }

  integer(name: string): number | undefined {
    const bytes = this.bytes(name);
    return bytes && scalars.i32(bytes);
  }

  short(name: string): number | undefined {
    const bytes = this.bytes(name);
    return bytes && scalars.i16(bytes);
  }

  text(name: string): string | undefined {
    const bytes = this.bytes(name);
    return bytes && scalars.utf16(bytes);
  }

  /** Text, with the empty string treated as absent. */
  nonEmptyText(name: string): string | undefined {
    return this.text(name) || undefined;
  }

  date(name: string): DateTime | undefined {
    const bytes = this.bytes(name);
    return bytes && scalars.compactTimestamp(bytes);
  }

  guid(name: string): string | undefined {
    const bytes = this.bytes(name);
    return bytes && scalars.guid(bytes);
  }

  duration(name: string): Duration | undefined {
    const field = this.map.get(name);
    const bytes = field && this.fieldBytes(field);
    const raw = bytes && scalars.i32(bytes);
    if (!field || raw === undefined) return undefined;
    return scalars.duration(raw, this.unitCode(field) ?? DEFAULT_DURATION_UNIT);
  }

  work(name: string): Work | undefined {
    const bytes = this.bytes(name);
    return bytes && scalars.work(bytes);
  }

  cost(name: string): Cost | undefined {
    const bytes = this.bytes(name);
    return bytes && scalars.cost(bytes);
  }

  units(name: string): Units | undefined {
    const bytes = this.bytes(name);
    return bytes && scalars.units(bytes);
  }

  rate(name: string): Rate | undefined {
    const field = this.map.get(name);
    const bytes = field && this.fieldBytes(field);
    if (!field || !bytes || bytes.length < 8) return undefined;
    return scalars.rate(bytes, scalars.rateUnit(this.unitCode(field) ?? -1));
  }

  /** Decodes a field by its descriptor's data type. */
  value(field: Field): Value | undefined {
    const raw = this.fieldBytes(field);
    if (!raw) return undefined;
    const type = field.dataType;
    if (SHORT_TYPES.has(type)) return wrap("integer", scalars.i16(raw));
    switch (type) {
      case "STRING":
        return { type: "text", raw: scalars.utf16(raw) };
      case "GUID":
        return wrap("guid", scalars.guid(raw));
      case "DATE":
        return wrap("date", scalars.compactTimestamp(raw));
      case "INTEGER":
        return wrap("integer", scalars.i32(raw));
      case "BOOLEAN": {
        const value = scalars.i16(raw);
        return value === undefined ? undefined : { type: "flag", raw: value !== 0 };
      }
      case "NUMERIC":
        return scalars.numberValue(raw);
      case "WORK":
        return tag("work", scalars.work(raw));
      case "CURRENCY":
        return tag("cost", scalars.cost(raw));
      case "UNITS":
        return tag("units", scalars.units(raw));
      case "RATE":
        if (raw.length < 8) return undefined;
        return tag("rate", scalars.rate(raw, scalars.rateUnit(this.unitCode(field) ?? -1)));
      case "DURATION": {
        const value = scalars.i32(raw);
        if (value === undefined) return undefined;
        return tag(
          "duration",
          scalars.duration(value, this.unitCode(field) ?? DEFAULT_DURATION_UNIT),
        );
      }
      default:
        // NOTES, BINARY, and any type without a scalar decoding.
        return { type: "binary", raw: scalars.copy(raw) };
    }
  }

  /**
   * Decodes every field outside `base` into `extended`, honouring the read
   * options. `inspect` sees each kept value before it is stored.
   */
  extended(
    base: ReadonlySet<string>,
    options: { preserveUnknownFields: boolean; includeCustomFlags: boolean },
    inspect?: (field: Field, value: Value) => void,
  ): Extended {
    const extended: Extended = {};
    for (const field of this.map.fields) {
      if (base.has(field.name)) continue;
      if (!options.preserveUnknownFields && field.native) continue;
      if (!options.includeCustomFlags && field.flag) continue;
      const value = this.value(field);
      if (!value) continue;
      inspect?.(field, value);
      extended[field.key] = value;
    }
    return extended;
  }

  /**
   * Finds the unit code that scales a duration or rate field. The descriptor
   * names its unit field where the appendices record one; otherwise the
   * `<NAME>_UNITS` convention that resource rates use applies.
   */
  private unitCode(field: Field): number | undefined {
    const named = field.unitsField === undefined ? undefined : this.short(field.unitsField);
    return named ?? this.short(`${field.name}_UNITS`);
  }

  private fieldBytes(field: Field): Uint8Array | undefined {
    if (field.block < 0) return this.varMeta.payload(this.varData, this.owner, field.at);
    const record = field.block === 0 ? this.row.primary : this.row.secondary;
    if (!record || field.at + field.width > record.length) return undefined;
    return record.subarray(field.at, field.at + field.width);
  }
}

function wrap<T extends "integer" | "guid" | "date">(
  type: T,
  raw: (T extends "integer" ? number : string) | undefined,
): Value | undefined {
  return raw === undefined ? undefined : ({ type, raw } as Value);
}

// `type` first, then the scalar's own keys, as the specification orders them.
function tag(type: string, value: object | undefined): Value | undefined {
  return value === undefined ? undefined : ({ type, ...value } as Value);
}
