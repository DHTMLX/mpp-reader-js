// The child elements of one MSPDI entity element, Rust
// `formats/mspdi/element.rs`.
//
// An entity's readers take base properties by element name. Whatever is left
// is either a simple element, which lands in `extended` under an element key
// (`"mspdi:FreeSlack"`) as text, or a nested structure, which is reported
// once per element kind as `opaque_content` unless a reader took it.
// Elements are matched by local name, so a prefix changes nothing.

import { elementKey } from "../mpp/keys.js";
import type { ReaderOptions } from "../mpp/index.js";
import type { DateTime, Duration, EntityRef, Extended, FieldKey } from "../types.js";
import type { Ctx } from "./context.js";
import { elements, hasElements, joinedText } from "./dom.js";
import * as scalars from "./scalars.js";
import { trim } from "./text.js";

export function mspdiKey(name: string): FieldKey {
  return elementKey("mspdi", name);
}

/** The child elements of `node` whose local name is `name`. */
export function children(node: Element, name: string): Element[] {
  return elements(node).filter((child) => child.localName === name);
}

/** The text of the first child element named `name`, when it is not blank. */
export function childText(node: Element, name: string): string | undefined {
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.nodeType === 1 && (child as Element).localName === name) return text(child as Element);
  }
  return undefined;
}

/** An element's text, when it is not blank. */
function text(node: Element): string | undefined {
  const value = joinedText(node);
  return value === undefined || trim(value) === "" ? undefined : value;
}

/**
 * The end of a message about a value that could not be read: it stays in
 * `extended` only when unknown fields are preserved.
 */
export function keptAsText(options: ReaderOptions): string {
  return options.preserveUnknownFields
    ? "it is kept as text"
    : "it is dropped, because unknown fields are not preserved";
}

interface Entry {
  name: string;
  node: Element;
  taken: boolean;
}

export class Fields {
  private readonly simple: Entry[] = [];
  private readonly byName = new Map<string, Entry>();
  private remaining: Element[] = [];

  private constructor(
    private readonly path: string,
    private readonly entity: EntityRef | undefined,
  ) {}

  /**
   * Splits the children of `node` into simple and nested elements. A
   * repeated simple element keeps its first value and is reported as
   * `duplicate_key`.
   */
  static collect(node: Element, path: string, entity: EntityRef | undefined, ctx: Ctx): Fields {
    const fields = new Fields(path, entity);
    for (const child of elements(node)) {
      const name = child.localName;
      if (hasElements(child)) {
        fields.remaining.push(child);
      } else if (fields.byName.has(name)) {
        ctx.report(
          "warning",
          "duplicate_key",
          child,
          path,
          entity,
          mspdiKey(name),
          `repeated element ${name}; the first value is kept`,
        );
      } else {
        const entry = { name, node: child, taken: false };
        fields.simple.push(entry);
        fields.byName.set(name, entry);
      }
    }
    return fields;
  }

  /** Takes the nested elements named `name`, so they are not reported as opaque. */
  nested(name: string): Element[] {
    const taken = this.remaining.filter((node) => node.localName === name);
    this.remaining = this.remaining.filter((node) => node.localName !== name);
    return taken;
  }

  /** Takes a simple element's text; empty text is absent. */
  text(name: string): string | undefined {
    const entry = this.byName.get(name);
    if (!entry) return undefined;
    entry.taken = true;
    return text(entry.node);
  }

  string(name: string): string | undefined {
    return this.text(name);
  }

  /**
   * Takes a simple element through `parse`. A value that does not parse is
   * reported as `unknown_value` and left in place, so it lands in
   * `extended` as text when unknown fields are preserved.
   */
  parse<T>(name: string, ctx: Ctx, parse: (text: string) => T | undefined): T | undefined {
    const entry = this.byName.get(name);
    if (!entry) return undefined;
    const value = text(entry.node);
    if (value === undefined) {
      entry.taken = true;
      return undefined;
    }
    const parsed = parse(value);
    if (parsed !== undefined) {
      entry.taken = true;
      return parsed;
    }
    ctx.report(
      "warning",
      "unknown_value",
      entry.node,
      this.path,
      this.entity,
      mspdiKey(name),
      `${name} value could not be read; ${keptAsText(ctx.options)}`,
    );
    return undefined;
  }

  /** Reports a decoded value with no known meaning as `unknown_value`; the element is consumed. */
  unknown(name: string, ctx: Ctx, message: string): void {
    const entry = this.byName.get(name);
    if (entry) {
      ctx.report("warning", "unknown_value", entry.node, this.path, this.entity, mspdiKey(name), message);
    }
  }

  /** Puts a taken element back, so it lands in `extended`. */
  keep(name: string): void {
    const entry = this.byName.get(name);
    if (entry) entry.taken = false;
  }

  integer(name: string, ctx: Ctx): number | undefined {
    return this.parse(name, ctx, scalars.integer);
  }

  id(name: string, ctx: Ctx): number | undefined {
    return this.parse(name, ctx, scalars.i32);
  }

  boolean(name: string, ctx: Ctx): boolean | undefined {
    return this.parse(name, ctx, scalars.boolean);
  }

  date(name: string, ctx: Ctx): DateTime | undefined {
    return this.parse(name, ctx, scalars.dateTime);
  }

  code(name: string, ctx: Ctx): number | undefined {
    return this.parse(name, ctx, scalars.code);
  }

  /** An ISO 8601 duration element scaled by its format element. */
  duration(name: string, format: string, fallback: number, ctx: Ctx): Duration | undefined {
    const code = this.code(format, ctx) ?? fallback;
    const value = this.parse(name, ctx, (text) => scalars.duration(text, code));
    return this.checkUnit(name, value, ctx);
  }

  /** An integer count of tenths of a minute scaled by its format element. */
  tenths(name: string, format: string | undefined, fallback: number, ctx: Ctx): Duration | undefined {
    const code = (format === undefined ? undefined : this.code(format, ctx)) ?? fallback;
    const value = this.parse(name, ctx, (text) => scalars.tenths(text, code));
    return this.checkUnit(name, value, ctx);
  }

  private checkUnit(name: string, value: Duration | undefined, ctx: Ctx): Duration | undefined {
    if (value !== undefined && typeof value.unit === "object") {
      this.unknown(name, ctx, "unknown duration unit retained as a raw code");
    }
    return value;
  }

  /**
   * The remaining simple elements as element keys with text values, in
   * document order, and one `opaque_content` per remaining nested kind.
   */
  finish(ctx: Ctx): Extended {
    const extended: Extended = {};
    for (const nested of this.remaining) {
      const name = nested.localName;
      ctx.report(
        "info",
        "opaque_content",
        nested,
        `${this.path}/${name}`,
        undefined,
        undefined,
        `${name} is not decoded`,
      );
    }
    if (!ctx.options.preserveUnknownFields) return extended;
    for (const entry of this.simple) {
      if (entry.taken) continue;
      const value = text(entry.node);
      if (value !== undefined) extended[mspdiKey(entry.name)] = { type: "text", raw: value };
    }
    return extended;
  }
}
