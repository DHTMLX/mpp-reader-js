// Custom fields, Rust `formats/mspdi/extended.rs`: the
// project's `ExtendedAttributes` catalog and the `ExtendedAttribute` values
// of tasks, resources, and assignments.
//
// `FieldID` is an MPP field ID (`188743731` = `0x0B400033`, Task Text1), so a
// value is resolved to a shared slot through the MPP field registry. The
// registry does not name every custom field: task and resource flags and
// outline codes are resolved by `unlistedSlot`, from Microsoft's published
// `PjField` constants, with or without a definition. An ID neither resolves
// falls back to the slot the file's own definition names in `FieldName`
// (`Flag1`, `Outline Code1`); `FieldName` is written in the application's
// language, so this is the last resort. An ID that resolves to no slot keeps
// a native key with its text.

import type { Entity } from "../mpp/fieldmap.js";
import { TASK } from "../mpp/fieldmap.js";
import { nativeKey, sharedSlot, type CustomKind } from "../mpp/keys.js";
import type { ReaderOptions } from "../mpp/index.js";
import type { CustomFieldCatalog, CustomFieldDefinition, EntityRef, Extended, FieldKey, Value } from "../types.js";
import type { Ctx } from "./context.js";
import { childText, children, keptAsText } from "./element.js";
import * as scalars from "./scalars.js";
import { trim } from "./text.js";

const DEFINITION_PATH = "Project/ExtendedAttributes/ExtendedAttribute";

/** A shared custom slot, Rust `CustomSlot`. */
interface Slot {
  kind: CustomKind;
  index: number;
}

interface Key {
  key: FieldKey;
  /** Present for a shared slot. */
  kind: CustomKind | undefined;
}

interface Definition {
  id: number;
  /** The slot `FieldName` names, used when the registry has no entry. */
  namedSlot: Slot | undefined;
  alias: string | undefined;
}

export function definitions(containers: Element[], ctx: Ctx): CustomFields {
  const found: Definition[] = [];
  for (const container of containers) {
    for (const node of children(container, "ExtendedAttribute")) {
      const id = fieldId(node);
      if (id === undefined) {
        ctx.skipped(node, DEFINITION_PATH, "project", "custom field definition has no readable FieldID");
        continue;
      }
      if (found.some((definition) => definition.id === id)) {
        ctx.report(
          "warning",
          "duplicate_key",
          node,
          DEFINITION_PATH,
          "project",
          undefined,
          "repeated custom field definition; the first is kept",
        );
        continue;
      }
      const name = childText(node, "FieldName");
      found.push({
        id,
        namedSlot: name === undefined ? undefined : slotFromName(name),
        alias: childText(node, "Alias"),
      });
    }
  }
  return new CustomFields(found);
}

function fieldId(node: Element): number | undefined {
  const text = childText(node, "FieldID");
  return text === undefined ? undefined : scalars.bounded(text, 0, 0xffff_ffff);
}

/**
 * The slot of a task or resource Flag1–20 or Outline Code1–10 field ID,
 * which the MPP registry does not list. The IDs are Microsoft's `PjField`
 * constants (`pjTaskFlag1` … `pjResourceOutlineCode10`): task flags 1–10
 * and 11–20 are two runs, resource Flag10 precedes Flag1, and outline codes
 * step by two. Assignment flags have no published constant.
 */
export function unlistedSlot(id: number): Slot | undefined {
  const flag = (index: number): Slot => ({ kind: "flag", index });
  const outline = (index: number): Slot => ({ kind: "outline_code", index });
  if (id >= 188_743_752 && id <= 188_743_761) return flag(id - 188_743_751);
  if (id >= 188_743_972 && id <= 188_743_981) return flag(id - 188_743_961);
  if (id >= 188_744_096 && id <= 188_744_114 && id % 2 === 0) return outline((id - 188_744_096) / 2 + 1);
  if (id === 205_521_022) return flag(10);
  if (id >= 205_521_023 && id <= 205_521_031) return flag(id - 205_521_022);
  if (id >= 205_521_091 && id <= 205_521_100) return flag(id - 205_521_080);
  if (id >= 205_521_174 && id <= 205_521_192 && id % 2 === 0) return outline((id - 205_521_174) / 2 + 1);
  return undefined;
}

/** `Text1`, `Outline Code1`, `Flag20` → the shared slot of that name. */
export function slotFromName(name: string): Slot | undefined {
  const upper = trim(name)
    .replace(/[a-z]/g, (letter) => letter.toUpperCase())
    .replaceAll(" ", "_");
  return slot(upper);
}

function slot(name: string): Slot | undefined {
  const found = sharedSlot(name);
  return found && { kind: found.kind, index: Number(found.key.slice(found.kind.length)) };
}

export class CustomFields {
  constructor(private readonly definitions: readonly Definition[]) {}

  /** The shared slot of a field ID of `entity`'s class, if any. */
  private slot(id: number, entity: Entity): Slot | undefined {
    if (id >>> 16 !== entity.fieldClass) return undefined;
    const field = entity.fallback().byId.get(id);
    return (
      (field && slot(field.name)) ??
      unlistedSlot(id) ??
      this.definitions.find((definition) => definition.id === id)?.namedSlot
    );
  }

  private key(id: number, entity: Entity): Key {
    const found = this.slot(id, entity);
    return found
      ? { key: `${found.kind}${found.index}`, kind: found.kind }
      : { key: nativeKey(id, "mspdi"), kind: undefined };
  }

  /**
   * Adds an entity's `ExtendedAttribute` values to `extended`, typed by
   * slot kind. A value that does not parse as its kind keeps a native key
   * with its text and is reported as `unknown_value`.
   */
  values(
    nodes: Element[],
    entity: Entity,
    entityPath: string,
    reference: EntityRef,
    extended: Extended,
    ctx: Ctx,
  ): void {
    const path = `${entityPath}/ExtendedAttribute`;
    for (const node of nodes) {
      const id = fieldId(node);
      if (id === undefined) {
        ctx.skipped(node, path, reference, "custom field value has no readable FieldID");
        continue;
      }
      const text = childText(node, "Value");
      if (text === undefined) continue;
      let key = this.key(id, entity);
      let value: Value | undefined =
        key.kind === undefined ? { type: "text", raw: text } : typed(key.kind, text, node);
      if (value === undefined) {
        ctx.report(
          "warning",
          "unknown_value",
          node,
          path,
          reference,
          key.key,
          `custom field value does not match its field type; ${keptAsText(ctx.options)}`,
        );
        key = { key: nativeKey(id, "mspdi"), kind: undefined };
        value = { type: "text", raw: text };
      }
      if (!retained(key, ctx.options)) continue;
      if (Object.prototype.hasOwnProperty.call(extended, key.key)) {
        ctx.report(
          "warning",
          "duplicate_key",
          node,
          path,
          reference,
          key.key,
          "repeated custom field value; the first is kept",
        );
        continue;
      }
      extended[key.key] = value;
    }
  }

  /**
   * The task definitions, with their aliases, in document order. Resource
   * and assignment definitions are left out: the catalog has no entity
   * class, and their slots would collide with the task slots.
   */
  catalog(options: ReaderOptions): CustomFieldCatalog {
    const definitions: CustomFieldDefinition[] = [];
    for (const definition of this.definitions) {
      if (definition.id >>> 16 !== TASK.fieldClass) continue;
      const key = this.key(definition.id, TASK);
      if (!retained(key, options) || definitions.some((item) => item.key === key.key)) continue;
      definitions.push(
        definition.alias === undefined ? { key: key.key } : { key: key.key, name: definition.alias },
      );
    }
    return { definitions };
  }
}

/**
 * Applies the read options: native keys need `preserveUnknownFields`, flag
 * slots need `includeCustomFlags`.
 */
function retained(key: Key, options: ReaderOptions): boolean {
  if (key.kind === "flag") return options.includeCustomFlags;
  if (key.kind !== undefined) return true;
  return options.preserveUnknownFields;
}

/**
 * A value's text as its slot kind: costs in hundredths of a currency unit
 * and durations in tenths of a minute, like the base properties.
 */
function typed(kind: CustomKind, text: string, node: Element): Value | undefined {
  switch (kind) {
    case "text":
    case "outline_code":
      return { type: "text", raw: text };
    case "number": {
      const raw = scalars.number(text);
      return raw === undefined ? undefined : { type: "number", raw };
    }
    case "cost": {
      const cost = scalars.cost(text);
      return cost && { type: "cost", ...cost };
    }
    case "duration": {
      const format = childText(node, "DurationFormat");
      const code = (format === undefined ? undefined : scalars.code(format)) ?? scalars.DAYS;
      const duration = scalars.duration(text, code);
      return duration && { type: "duration", ...duration };
    }
    case "start":
    case "finish":
    case "date": {
      const date = scalars.dateTime(text);
      return date === undefined ? undefined : { type: "date", raw: date };
    }
    case "flag": {
      const flag = scalars.boolean(text);
      return flag === undefined ? undefined : { type: "flag", raw: flag };
    }
  }
}
