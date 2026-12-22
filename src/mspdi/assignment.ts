// Assignments: `Assignments/Assignment`, Rust `formats/mspdi/assignment.rs`.
//
// The `Assignment` rules apply in order: the null resource (`-65535`, a task
// without resources) is dropped silently; a repeated UID keeps the first
// (`duplicate_key`); a task or resource that was not decoded, or a
// task/resource pair of an earlier assignment, is skipped with a warning
// `record_skipped`.

import { ASSIGNMENT } from "../mpp/fieldmap.js";
import * as mpp from "../mpp/scalars.js";
import { compact, type Draft } from "../mpp/shared.js";
import type { Assignment, Extended, Resource, Task, Unit } from "../types.js";
import { uid, type Ctx } from "./context.js";
import { childText, children, Fields } from "./element.js";
import type { CustomFields } from "./extended.js";
import { notes } from "./resource.js";
import * as scalars from "./scalars.js";

const PATH = "Project/Assignments/Assignment";
const NULL_RESOURCE = -65_535;

type AssignmentDraft = Draft<Assignment> & { id: number; task: number; resource: number; extended: Extended };

export function readAssignments(
  containers: Element[],
  tasks: readonly Task[],
  resources: readonly Resource[],
  custom: CustomFields,
  ctx: Ctx,
): Assignment[] {
  const taskIds = new Set(tasks.map((task) => task.id));
  const resourceIds = new Set(resources.map((resource) => resource.id));
  const seen = new Set<number>();
  const pairs = new Set<string>();
  const assignments: Assignment[] = [];
  for (const node of containers.flatMap((container) => children(container, "Assignment"))) {
    const id = uid(node, PATH, "assignment", ctx);
    if (id === undefined) continue;
    const entity = { assignment: id };
    const reference = (name: string): number | undefined => {
      const text = childText(node, name);
      return text === undefined ? undefined : scalars.i32(text);
    };
    const task = reference("TaskUID");
    const resource = reference("ResourceUID");
    if (task === undefined || resource === undefined) {
      ctx.skipped(node, PATH, entity, "assignment has no readable TaskUID or ResourceUID");
      continue;
    }
    if (resource === NULL_RESOURCE) continue;
    if (seen.has(id)) {
      ctx.duplicate(node, PATH, entity, "assignment");
      continue;
    }
    seen.add(id);
    const pair = `${task}/${resource}`;
    let rejection: string | undefined;
    if (!taskIds.has(task)) {
      rejection = "assignment refers to a task the file does not contain";
    } else if (!resourceIds.has(resource)) {
      rejection = "assignment refers to a resource the file does not contain";
    } else if (pairs.has(pair)) {
      rejection = "assignment repeats the task and resource of an earlier assignment";
    } else {
      pairs.add(pair);
    }
    if (rejection !== undefined) {
      ctx.skipped(node, PATH, entity, rejection);
      continue;
    }
    const fields = Fields.collect(node, PATH, entity, ctx);
    const assignment = decode(id, task, resource, fields, ctx);
    const values = fields.nested("ExtendedAttribute");
    assignment.extended = fields.finish(ctx);
    custom.values(values, ASSIGNMENT, PATH, entity, assignment.extended, ctx);
    assignments.push(compact<Assignment>(assignment));
  }
  return assignments;
}

/** The base properties, read in Rust's order, which is their diagnostics' order. */
function decode(id: number, task: number, resource: number, fields: Fields, ctx: Ctx): AssignmentDraft {
  for (const name of ["UID", "TaskUID", "ResourceUID"]) fields.text(name);
  const assignment: AssignmentDraft = {
    id,
    task,
    resource,
    guid: fields.parse("GUID", ctx, scalars.guid),
    units: fields.parse("Units", ctx, scalars.units),
    start: fields.date("Start", ctx),
    finish: fields.date("Finish", ctx),
    work: fields.parse("Work", ctx, scalars.work),
    actual_work: fields.parse("ActualWork", ctx, scalars.work),
    remaining_work: fields.parse("RemainingWork", ctx, scalars.work),
    overtime_work: fields.parse("OvertimeWork", ctx, scalars.work),
    cost: fields.parse("Cost", ctx, scalars.cost),
    actual_cost: fields.parse("ActualCost", ctx, scalars.cost),
    remaining_cost: fields.parse("RemainingCost", ctx, scalars.cost),
    leveling_delay: fields.tenths("LevelingDelay", "LevelingDelayFormat", scalars.DAYS, ctx),
    // `Delay` has no format element; its unit is days, the unit MPP gives an
    // assignment delay too.
    delay: fields.tenths("Delay", undefined, scalars.DAYS, ctx),
    rate_table: undefined,
    rate_scale: undefined,
    notes: undefined,
    extended: {},
  };
  const rateTable = fields.integer("CostRateTable", ctx);
  assignment.rate_table = rateTable === undefined ? undefined : mpp.rateTableId(rateTable);
  if (typeof assignment.rate_table === "object") {
    fields.unknown("CostRateTable", ctx, "unknown cost rate table retained as a raw code");
  }
  assignment.rate_scale = rateScale(fields, ctx);
  const notesText = fields.text("Notes");
  assignment.notes = notesText === undefined ? undefined : notes(notesText);
  return assignment;
}

/**
 * `HasFixedRateUnits` 1 is a fixed quantity, which Project writes with
 * `RateScale` 0. When the two contradict each other the scale decides, as when
 * Project reads such a file. A code with no meaning gives no scale and stays in
 * `extended`.
 */
function rateScale(fields: Fields, ctx: Ctx): Unit | undefined {
  const fixed = fields.boolean("HasFixedRateUnits", ctx) === true;
  const code = fields.integer("RateScale", ctx);
  if (code === undefined) return undefined;
  const scale = mpp.rateScale(code);
  if (scale === "fixed") return undefined;
  if (scale === undefined) {
    fields.unknown("RateScale", ctx, "unknown rate scale; the scale is left absent");
    fields.keep("RateScale");
  } else if (fixed) {
    fields.unknown(
      "HasFixedRateUnits",
      ctx,
      "fixed quantity contradicts the rate scale; the scale is used",
    );
  }
  return scale;
}
