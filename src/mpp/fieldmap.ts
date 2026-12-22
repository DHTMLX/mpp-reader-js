// Runtime field maps and their built-in fallback (§5.6).

import type { Diagnostics } from "../diagnostics.js";
import type { EntityRef, FieldKey } from "../types.js";
import {
  assignmentFields,
  propertyKey,
  resourceFields,
  taskFields,
  type FieldRegistry,
} from "./generated/index.js";
import { nativeKey, sharedSlot } from "./keys.js";
import type { Props } from "./props.js";
import { u16, u32 } from "./scalars.js";

const PROPS_STREAM = "   114/Props";
const DESCRIPTOR_WIDTH = 28;

/**
 * The entity tables this reader decodes through the generic field-map path.
 *
 * Calendars and relations are absent on purpose: they have fixed
 * record layouts (§7, §10) with no field map.
 */
export interface Entity {
  /** The human-readable noun used in diagnostics. */
  label: "task" | "resource" | "assignment";
  storage: string;
  /** Field-map property keys in the order they are tried (§5.6). */
  fieldMapKeys: readonly string[];
  /** The high half of every field identifier of this entity. */
  fieldClass: number;
  fallback: () => FieldRegistry;
  reference: (id: number) => EntityRef;
}

export const TASK: Entity = {
  label: "task",
  storage: "   114/TBkndTask",
  fieldMapKeys: ["TASK_FIELD_MAP", "TASK_FIELD_MAP2"],
  fieldClass: 0x0b40,
  fallback: taskFields,
  reference: (id) => ({ task: id }),
};

export const RESOURCE: Entity = {
  label: "resource",
  storage: "   114/TBkndRsc",
  fieldMapKeys: ["RESOURCE_FIELD_MAP", "RESOURCE_FIELD_MAP2"],
  fieldClass: 0x0c40,
  fallback: resourceFields,
  reference: (id) => ({ resource: id }),
};

export const ASSIGNMENT: Entity = {
  label: "assignment",
  storage: "   114/TBkndAssn",
  fieldMapKeys: ["ASSIGNMENT_FIELD_MAP", "ASSIGNMENT_FIELD_MAP2"],
  fieldClass: 0x0f40,
  fallback: assignmentFields,
  reference: (id) => ({ assignment: id }),
};

/** Where one field of an entity lives and how it is decoded. */
export interface Field {
  name: string;
  dataType: string;
  unitsField: string | undefined;
  id: number;
  /** The fixed block (0 primary, 1 secondary), or -1 for a variable payload. */
  block: number;
  /** The byte offset in the fixed block, or the variable payload key. */
  at: number;
  width: number;
  /** The output key: a shared custom slot, or the native identifier. */
  key: FieldKey;
  /** The key is format-native rather than a shared slot. */
  native: boolean;
  /** The key is a shared `flagN` slot. */
  flag: boolean;
}

const KNOWN_CATEGORIES = new Set([0x02, 0x03, 0x05, 0x08, 0x0b, 0x13, 0x1d, 0x48, 0x64, 0x65, 0x66]);

export class FieldMap {
  private readonly names = new Map<string, Field>();
  /**
   * Position of each descriptor in the stored map, by field ID. A field's
   * metadata bit is at its position (§8.3). Empty for the compiled map.
   */
  private positions = new Map<number, number>();

  private constructor(
    readonly fields: readonly Field[],
    readonly fallback: boolean,
    /** `[offset in Props, field id]` of each unusable descriptor. */
    readonly malformed: readonly (readonly [number, number])[],
    readonly unknown: readonly number[],
    /** `[category, occurrences]` of metadata without a placement rule. */
    readonly opaqueMetadata: readonly (readonly [number, number])[],
  ) {
    // A repeated name resolves to its last descriptor.
    for (const field of fields) this.names.set(field.name, field);
  }

  static forEntity(props: Props, entity: Entity): FieldMap {
    const mapKey = entity.fieldMapKeys.map(propertyKey).find((key) => props.get(key) !== undefined);
    const bytes = mapKey === undefined ? undefined : props.get(mapKey);
    if (mapKey === undefined || !bytes) return FieldMap.compiled(entity, [], []);
    const payloadOffset = props.offset(mapKey) ?? 0;
    if (bytes.length < DESCRIPTOR_WIDTH || bytes.length % DESCRIPTOR_WIDTH !== 0) {
      return FieldMap.compiled(entity, [], []);
    }
    const known = entity.fallback().byId;
    const fields: Field[] = [];
    let block = 0;
    let previousOffset: number | undefined;
    const malformed: [number, number][] = [];
    const unknown: number[] = [];
    const opaqueMetadata: [number, number][] = [];
    const positions = new Map<number, number>();
    for (let index = 0; index * DESCRIPTOR_WIDTH < bytes.length; index += 1) {
      const at = index * DESCRIPTOR_WIDTH;
      const offset = u16(bytes, at + 4)!;
      const id = u32(bytes, at + 12)!;
      if (!positions.has(id)) positions.set(id, index);
      if (id >>> 16 !== entity.fieldClass) continue;
      const category = u16(bytes, at + 20)!;
      if (!KNOWN_CATEGORIES.has(category)) {
        malformed.push([payloadOffset + at, id]);
        continue;
      }
      if (category === 0x0b || category === 0x64) {
        const existing = opaqueMetadata.find((entry) => entry[0] === category);
        if (existing) existing[1] += 1;
        else opaqueMetadata.push([category, 1]);
        continue;
      }
      const descriptor = known.get(id);
      if (!descriptor) unknown.push(id);
      const sizeHint = u16(bytes, at + 22)!;
      let fieldBlock: number;
      let fieldAt: number;
      if (offset === 0xffff) {
        fieldBlock = -1;
        fieldAt = id & 0xffff;
      } else {
        // Offsets ascend within a block; a drop starts the secondary block.
        if (previousOffset !== undefined && offset < previousOffset) block = 1;
        previousOffset = offset;
        fieldBlock = block;
        fieldAt = offset;
      }
      const dataType = descriptor?.dataType ?? "BINARY";
      fields.push(
        field(
          descriptor?.name ?? `UNKNOWN_${id.toString(16).toUpperCase().padStart(8, "0")}`,
          dataType,
          descriptor?.unitsField,
          id,
          fieldBlock,
          fieldAt,
          sizeHint > 0 ? sizeHint : descriptor ? width(dataType) : 1,
        ),
      );
    }
    const map =
      fields.length === 0
        ? FieldMap.compiled(entity, malformed, opaqueMetadata)
        : new FieldMap(fields, false, malformed, unknown, opaqueMetadata);
    map.positions = positions;
    return map;
  }

  /** The built-in fallback map, used when the file's own map is absent or unusable. */
  private static compiled(
    entity: Entity,
    malformed: readonly (readonly [number, number])[],
    opaqueMetadata: readonly (readonly [number, number])[],
  ): FieldMap {
    const fields = entity
      .fallback()
      .fields.map((entry) =>
        field(
          entry.name,
          entry.dataType,
          entry.unitsField,
          entry.id,
          entry.block,
          entry.at,
          width(entry.dataType),
        ),
      );
    return new FieldMap(fields, true, malformed, [], opaqueMetadata);
  }

  get(name: string): Field | undefined {
    return this.names.get(name);
  }

  /**
   * The position of field `id` among the stored descriptors, which is the
   * index of its bit in a metadata row's bitmap.
   */
  position(id: number): number | undefined {
    return this.positions.get(id);
  }

  /** The widest extent any field of a fixed block reaches. */
  maximum(block: number): number {
    let maximum = 0;
    for (const field of this.fields) {
      if (field.block === block) maximum = Math.max(maximum, field.at + field.width);
    }
    return maximum;
  }

  /**
   * Reports how the map was built: the fallback, malformed descriptors, and,
   * when unknown fields are preserved, the unknown fields and the metadata
   * categories that carry no placement rule.
   */
  report(entity: Entity, preserveUnknownFields: boolean, diagnostics: Diagnostics): void {
    const label = entity.label;
    if (this.fallback) {
      diagnostics.simple(
        "warning",
        "fallback_field_map",
        PROPS_STREAM,
        `${label} runtime field map is absent or unusable; the built-in fallback field map is used`,
      );
    }
    for (const [offset, id] of this.malformed) {
      diagnostics.push({
        severity: "error",
        code: "malformed_descriptor",
        stream: PROPS_STREAM,
        offset,
        field: nativeKey(id),
        message: `${label} field-map descriptor has an unknown storage category`,
      });
    }
    if (!preserveUnknownFields) return;
    for (const id of this.unknown) {
      diagnostics.push({
        severity: "warning",
        code: "unknown_field",
        stream: PROPS_STREAM,
        field: nativeKey(id),
        message: `unknown ${label} field retained as binary content`,
      });
    }
    for (const [category, occurrences] of this.opaqueMetadata) {
      const code = category.toString(16).toUpperCase().padStart(2, "0");
      diagnostics.push({
        severity: "info",
        code: "opaque_content",
        stream: PROPS_STREAM,
        occurrences,
        message: `${label} field-map metadata category 0x${code} is recognized but its descriptor placement rule is not established`,
      });
    }
  }
}

function field(
  name: string,
  dataType: string,
  unitsField: string | undefined,
  id: number,
  block: number,
  at: number,
  fieldWidth: number,
): Field {
  const slot = sharedSlot(name);
  return {
    name,
    dataType,
    unitsField,
    id,
    block,
    at,
    width: fieldWidth,
    key: slot?.key ?? nativeKey(id),
    native: slot === undefined,
    flag: slot?.flag ?? false,
  };
}

const TWO_BYTE_TYPES = new Set([
  "SHORT",
  "BOOLEAN",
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
const FOUR_BYTE_TYPES = new Set(["INTEGER", "DATE", "DURATION"]);
const EIGHT_BYTE_TYPES = new Set(["NUMERIC", "WORK", "CURRENCY", "RATE", "UNITS"]);

/** The fixed width a data type occupies when its descriptor gives no size. */
export function width(dataType: string): number {
  if (TWO_BYTE_TYPES.has(dataType)) return 2;
  if (FOUR_BYTE_TYPES.has(dataType)) return 4;
  if (EIGHT_BYTE_TYPES.has(dataType)) return 8;
  return dataType === "GUID" ? 16 : 1;
}
