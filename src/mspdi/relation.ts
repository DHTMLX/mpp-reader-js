// Relations: each task's `PredecessorLink` elements, flattened, Rust
// `formats/mspdi/relation.rs`.
//
// MSPDI links have no UID, so relation IDs are synthesized: every
// `PredecessorLink` is numbered from 1 in document order, including the
// links of a task dropped for a missing or repeated UID, and a skipped link
// leaves a gap. Links are checked by the same rules as in the MPP reader.
// `CrossProject` does not decide anything: Project 2016 writes
// `CrossProject` 1 on local links, and a real cross-project link names a
// predecessor UID that is not in the file, so it is skipped as an absent task.

import { Ancestry, relationKind } from "../mpp/relation.js";
import { durationValue } from "../mpp/scalars.js";
import type { Relation, Task } from "../types.js";
import type { Ctx } from "./context.js";
import { Fields } from "./element.js";
import * as scalars from "./scalars.js";
import type { Links } from "./task.js";

const PATH = "Project/Tasks/Task/PredecessorLink";

export function readRelations(links: Links, tasks: readonly Task[], ctx: Ctx): Relation[] {
  const ancestry = new Ancestry(tasks);
  const relations: Relation[] = [];
  for (const [index, [to, node]] of links.entries()) {
    const id = Math.min(index + 1, 0x7fff_ffff);
    // The task was dropped and reported; its links only hold their numbers.
    if (to === undefined) continue;
    const entity = { relation: id };
    const fields = Fields.collect(node, PATH, entity, ctx);
    const from = fields.id("PredecessorUID", ctx);
    if (from === undefined) {
      ctx.skipped(node, PATH, entity, "link has no readable PredecessorUID");
      continue;
    }
    const rawKind = fields.integer("Type", ctx);
    if (rawKind === undefined) {
      ctx.skipped(node, PATH, entity, "link has no readable Type");
      continue;
    }
    const lag =
      fields.tenths("LinkLag", "LagFormat", scalars.DAYS, ctx) ?? durationValue(0, scalars.DAYS);
    const reason = ancestry.rejection(from, to);
    if (reason !== undefined) {
      ctx.skipped(node, PATH, entity, reason);
      continue;
    }
    const type = rawKind <= 0xffff ? relationKind(rawKind) : { unknown: rawKind };
    if (typeof type === "object") {
      fields.unknown("Type", ctx, "unknown relation type retained as a raw code");
    }
    relations.push({ id, from, to, type, lag, extended: fields.finish(ctx) });
  }
  return relations;
}
