// Shared decoding state of the MSPDI reader, Rust `formats/mspdi/mod.rs`
// `Ctx` and `uid`.

import { Diagnostics } from "../diagnostics.js";
import type { ReaderOptions } from "../mpp/index.js";
import type { DiagnosticCode, EntityRef, FieldKey, Severity } from "../types.js";
import { allElements } from "./dom.js";
import { childText } from "./element.js";
import { startTagOffsets } from "./positions.js";
import { i32 } from "./scalars.js";

/** Options, diagnostics, and how elements map to input offsets. */
export class Ctx {
  readonly diagnostics = new Diagnostics();
  private index: Map<Element, number> | undefined;
  private offsets: number[] = [];

  constructor(
    readonly options: ReaderOptions,
    /** The source text, before control characters were replaced. */
    private readonly text: string,
    /** The UTF-8 byte order mark length; `undefined` for UTF-16 input. */
    private readonly bom: number | undefined,
    private readonly document: Document,
  ) {}

  /**
   * The input byte offset of an element's start tag: the
   * k-th element in document order is the k-th start tag of the source text.
   * Built on first use. Absent for UTF-16 input.
   */
  offset(node: Element): number | undefined {
    if (this.bom === undefined) return undefined;
    if (!this.index) {
      this.index = new Map();
      const all = allElements(this.document);
      for (let position = 0; position < all.length; position += 1) this.index.set(all[position]!, position);
      this.offsets = startTagOffsets(this.text);
    }
    const position = this.index.get(node);
    const offset = position === undefined ? undefined : this.offsets[position];
    return offset === undefined ? undefined : this.bom + offset;
  }

  report(
    severity: Severity,
    code: DiagnosticCode,
    node: Element,
    path: string,
    entity: EntityRef | undefined,
    field: FieldKey | undefined,
    message: string,
  ): void {
    this.diagnostics.push({
      severity,
      code,
      stream: path,
      offset: this.offset(node),
      entity,
      field,
      message,
    });
  }

  /** A record dropped by a validation rule (warning `record_skipped`). */
  skipped(node: Element, path: string, entity: EntityRef | undefined, message: string): void {
    this.report("warning", "record_skipped", node, path, entity, undefined, message);
  }

  /** A repeated unique ID; the first record is kept. */
  duplicate(node: Element, path: string, entity: EntityRef, label: string): void {
    this.report(
      "warning",
      "duplicate_key",
      node,
      path,
      entity,
      undefined,
      `repeated ${label} UID; the first ${label} in document order is kept`,
    );
  }
}

/** Reads a UID element; a record without a readable one is skipped. */
export function uid(node: Element, path: string, label: string, ctx: Ctx): number | undefined {
  const text = childText(node, "UID");
  const value = text === undefined ? undefined : i32(text);
  if (value === undefined) ctx.skipped(node, path, undefined, `${label} has no readable UID`);
  return value;
}
