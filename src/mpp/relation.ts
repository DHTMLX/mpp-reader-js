// Task relations, `mpp-14.md` §10.
//
// Relations have no field map: `TBkndCons` stores fixed 20-byte records
// addressed by 10-byte metadata rows, and only the lag placement is
// version-dependent.

import type { Diagnostics } from "../diagnostics.js";
import { Failure } from "../error.js";
import type { Producer, Relation, RelationKind, Severity } from "../types.js";
import type { Container } from "./cfb.js";
import { durationValue, i16, i32, u16 } from "./scalars.js";
import { decodeMask, optionalStream } from "./shared.js";
import { fixedRecord, FixedMeta } from "./table.js";

const STORAGE = "   114/TBkndCons";
const META_ROW_WIDTH = 10;
const RECORD_WIDTH = 20;

const KINDS: readonly RelationKind[] = [
  "finish_to_finish",
  "finish_to_start",
  "start_to_finish",
  "start_to_start",
];

/** What relation validation needs to know about a task. */
export interface TaskParentage {
  id: number;
  parent?: number | undefined;
}

export function readRelations(
  container: Container,
  tasks: readonly TaskParentage[],
  producer: Producer,
  xorMask: number,
  diagnostics: Diagnostics,
): Relation[] {
  const stream = (name: string): string => `${STORAGE}/${name}`;
  // The storage is optional: a file with no dependencies simply omits it.
  const metaBytes = optionalStream(container, stream("FixedMeta"));
  const dataBytes = optionalStream(container, stream("FixedData"));
  if (!metaBytes || !dataBytes) return [];
  const data = decodeMask(dataBytes, xorMask);
  const meta = FixedMeta.parse(metaBytes, META_ROW_WIDTH);
  if (meta instanceof Failure) {
    diagnostics.simple(
      "error",
      "record_truncated",
      stream("FixedMeta"),
      `relation metadata could not be read: ${meta.message}`,
    );
    return [];
  }
  if (meta.declaredCount !== meta.rowCount) {
    diagnostics.simple(
      "warning",
      "count_mismatch",
      stream("FixedMeta"),
      "declared relation count differs from the physical stream",
    );
  }

  const version = producer.version ?? 14;
  if (version > 14) {
    diagnostics.simple(
      "warning",
      "unverified_layout",
      stream("FixedData"),
      "relation lag placement for this producer version has no fixture coverage",
    );
  }

  const ancestry = new Ancestry(tasks);
  // Keyed by unique ID in first-seen order; a later row replaces the value.
  const relations = new Map<number, Relation>();
  for (let index = 0; index < meta.rowCount; index += 1) {
    // A non-zero leading byte marks a row Project no longer considers live.
    if (meta.row(index)![0] !== 0) continue;
    const offset = meta.offset(index);
    const record = fixedRecord(data, meta, index, RECORD_WIDTH);
    if (!record) {
      skipped(offset, undefined, "error", "relation record offset is outside FixedData", diagnostics);
      continue;
    }
    if (record.length < RECORD_WIDTH) {
      skipped(
        offset,
        i32(record),
        "error",
        "relation record is shorter than its fixed layout",
        diagnostics,
      );
      continue;
    }
    const id = i32(record)!;
    const from = i32(record, 4)!;
    const to = i32(record, 8)!;
    const kindRaw = u16(record, 12)!;
    const kind = KINDS[kindRaw];
    const lag =
      version === 14
        ? durationValue(i32(record, 16)!, i16(record, 14)!)
        : durationValue(i32(record, 14)!, i16(record, 18)!);

    const reason = ancestry.rejection(from, to);
    if (reason !== undefined) {
      skipped(offset, id, "warning", reason, diagnostics);
      continue;
    }
    if (kind === undefined) {
      diagnostics.push({
        severity: "warning",
        code: "unknown_value",
        stream: stream("FixedData"),
        offset,
        entity: { relation: id },
        message: "unknown relation type retained as a raw code",
      });
    }
    // Duplicate physical rows exist; the later row is the live one.
    relations.set(id, { id, from, to, type: kind ?? { unknown: kindRaw }, lag, extended: {} });
  }
  return [...relations.values()];
}

/**
 * Resolved task parentage, used to reject the structurally invalid links
 * `mpp-14.md` §10 lists.
 */
export class Ancestry {
  private readonly parents = new Map<number, number | undefined>();

  constructor(tasks: readonly TaskParentage[]) {
    for (const task of tasks) this.parents.set(task.id, task.parent);
  }

  rejection(from: number, to: number): string | undefined {
    if (from === 0 || to === 0) return "relation refers to task unique ID zero";
    if (from === to) return "relation links a task to itself";
    if (!this.parents.has(from) || !this.parents.has(to)) {
      return "relation refers to a task the file does not contain";
    }
    if (this.isAncestor(to, from) || this.isAncestor(from, to)) {
      return "relation links a task to one of its own ancestors";
    }
    return undefined;
  }

  private isAncestor(candidate: number, descendant: number): boolean {
    let current = descendant;
    // The task reader already breaks self-parentage; the depth cap covers a
    // longer cycle in a damaged file.
    for (let depth = 0; depth < this.parents.size; depth += 1) {
      const parent = this.parents.get(current);
      if (parent === undefined) return false;
      if (parent === candidate) return true;
      current = parent;
    }
    return false;
  }
}

function skipped(
  offset: number | undefined,
  id: number | undefined,
  severity: Severity,
  message: string,
  diagnostics: Diagnostics,
): void {
  diagnostics.push({
    severity,
    code: "record_skipped",
    stream: `${STORAGE}/FixedData`,
    offset,
    entity: id === undefined ? undefined : { relation: id },
    message,
  });
}
