// Tasks: `Tasks/Task`, in document order, Rust `formats/mspdi/task.rs`.
//
// MSPDI stores no parent UID, so `parent` is derived from document order and
// `OutlineLevel`: a task's parent is the nearest earlier task with a lower
// level. Task UID 0 (the project summary, level 0) is kept and is never a
// parent; a task without `OutlineLevel` is never a parent either.

import { TASK } from "../mpp/fieldmap.js";
import { accrual } from "../mpp/scalars.js";
import { compact, type Draft } from "../mpp/shared.js";
import type { ConstraintKind, Extended, Percentage, Task } from "../types.js";
import type { MspdiCalendar } from "./calendar.js";
import { uid, type Ctx } from "./context.js";
import { hasElements } from "./dom.js";
import { children, Fields, mspdiKey } from "./element.js";
import type { CustomFields } from "./extended.js";
import { taskTypeOf } from "./project.js";
import { notes } from "./resource.js";
import * as scalars from "./scalars.js";

const PATH = "Project/Tasks/Task";

/**
 * Every `PredecessorLink` element in document order, with the successor it
 * belongs to; `undefined` when that task was dropped, so relation numbering
 * does not depend on which tasks were kept.
 */
export type Links = [number | undefined, Element][];

type TaskDraft = Draft<Task> & { id: number; extended: Extended };

export function readTasks(
  containers: Element[],
  calendars: readonly MspdiCalendar[],
  custom: CustomFields,
  ctx: Ctx,
): [Task[], Links] {
  const tasks: TaskDraft[] = [];
  const nodes: Element[] = [];
  const links: Links = [];
  const seen = new Set<number>();
  const calendarIds = new Set(calendars.map((calendar) => calendar.id));
  for (const node of containers.flatMap((container) => children(container, "Task"))) {
    const id = uid(node, PATH, "task", ctx);
    if (id === undefined) {
      links.push(...droppedLinks(node));
      continue;
    }
    const entity = { task: id };
    if (seen.has(id)) {
      ctx.duplicate(node, PATH, entity, "task");
      links.push(...droppedLinks(node));
      continue;
    }
    seen.add(id);
    const fields = Fields.collect(node, PATH, entity, ctx);
    const task = decode(id, fields, calendarIds, ctx);
    for (const link of fields.nested("PredecessorLink")) links.push([id, link]);
    const values = fields.nested("ExtendedAttribute");
    task.extended = fields.finish(ctx);
    custom.values(values, TASK, PATH, entity, task.extended, ctx);
    tasks.push(task);
    nodes.push(node);
  }
  deriveParents(tasks, nodes, ctx);
  return [tasks.map((task) => compact<Task>(task)), links];
}

/**
 * The links of a dropped task, counted for numbering only. Like
 * `Fields.nested`, only a `PredecessorLink` with child elements counts.
 */
function droppedLinks(node: Element): Links {
  return children(node, "PredecessorLink")
    .filter(hasElements)
    .map((link): [undefined, Element] => [undefined, link]);
}

/** A task with every key in declaration order, the order Rust serializes. */
function draft(id: number): TaskDraft {
  return {
    id,
    display_id: undefined,
    parent: undefined,
    outline_level: undefined,
    name: undefined,
    wbs: undefined,
    guid: undefined,
    scheduling: undefined,
    start: undefined,
    finish: undefined,
    duration: undefined,
    actual_start: undefined,
    actual_finish: undefined,
    constraint: undefined,
    deadline: undefined,
    work: undefined,
    cost: undefined,
    fixed_cost: undefined,
    fixed_cost_accrual: undefined,
    percent_complete: undefined,
    percent_work_complete: undefined,
    task_type: undefined,
    effort_driven: undefined,
    leveling_delay: undefined,
    priority: undefined,
    calendar: undefined,
    milestone: undefined,
    summary: undefined,
    open: undefined,
    active: undefined,
    notes: undefined,
    extended: {},
  };
}

/** The base properties, read in Rust's order, which is their diagnostics' order. */
function decode(id: number, fields: Fields, calendars: ReadonlySet<number>, ctx: Ctx): TaskDraft {
  fields.text("UID");
  const task = draft(id);
  task.display_id = fields.id("ID", ctx);
  task.name = fields.string("Name");
  task.wbs = fields.string("WBS");
  task.guid = fields.parse("GUID", ctx, scalars.guid);
  task.outline_level = fields.parse("OutlineLevel", ctx, (text) => scalars.bounded(text, 0, 0xffff));
  const manual = fields.boolean("Manual", ctx);
  task.scheduling = manual === undefined ? undefined : manual ? "manual" : "auto";
  task.start = fields.date("Start", ctx);
  task.finish = fields.date("Finish", ctx);
  task.duration = fields.duration("Duration", "DurationFormat", scalars.DAYS, ctx);
  task.actual_start = fields.date("ActualStart", ctx);
  task.actual_finish = fields.date("ActualFinish", ctx);
  const constraintType = fields.integer("ConstraintType", ctx);
  if (constraintType !== undefined) {
    const kind = constraintKind(constraintType);
    const date = fields.date("ConstraintDate", ctx);
    task.constraint = date === undefined ? { kind } : { kind, date };
    if (typeof kind === "object") {
      fields.unknown("ConstraintType", ctx, "unknown constraint type retained as a raw code");
    }
  }
  task.deadline = fields.date("Deadline", ctx);
  task.work = fields.parse("Work", ctx, scalars.work);
  task.cost = fields.parse("Cost", ctx, scalars.cost);
  task.fixed_cost = fields.parse("FixedCost", ctx, scalars.cost);
  const fixedCostAccrual = fields.integer("FixedCostAccrual", ctx);
  task.fixed_cost_accrual = fixedCostAccrual === undefined ? undefined : accrual(fixedCostAccrual);
  if (typeof task.fixed_cost_accrual === "object") {
    fields.unknown("FixedCostAccrual", ctx, "unknown accrual retained as a raw code");
  }
  task.percent_complete = percentage(fields, "PercentComplete", ctx);
  task.percent_work_complete = percentage(fields, "PercentWorkComplete", ctx);
  const type = fields.integer("Type", ctx);
  task.task_type = type === undefined ? undefined : taskTypeOf(type);
  if (typeof task.task_type === "object") {
    fields.unknown("Type", ctx, "unknown task type retained as a raw code");
  }
  task.effort_driven = fields.boolean("EffortDriven", ctx);
  task.leveling_delay = fields.tenths("LevelingDelay", "LevelingDelayFormat", scalars.DAYS, ctx);
  const priority = fields.id("Priority", ctx);
  task.priority = priority === undefined ? undefined : { raw: priority };
  const calendar = fields.id("CalendarUID", ctx);
  if (calendar !== undefined && calendar !== -1) {
    if (calendars.has(calendar)) {
      task.calendar = calendar;
    } else {
      fields.unknown(
        "CalendarUID",
        ctx,
        "task CalendarUID names no calendar; the task calendar is left absent",
      );
      fields.keep("CalendarUID");
    }
  }
  task.milestone = fields.boolean("Milestone", ctx);
  // `summary` is derived from the outline.
  fields.text("Summary");
  task.active = fields.boolean("Active", ctx);
  const notesText = fields.text("Notes");
  task.notes = notesText === undefined ? undefined : notes(notesText);
  return task;
}

function percentage(fields: Fields, name: string, ctx: Ctx): Percentage | undefined {
  const raw = fields.id(name, ctx);
  if (raw === undefined) return undefined;
  if (raw < 0 || raw > 100) fields.unknown(name, ctx, "out-of-range percentage retained");
  return { raw };
}

const CONSTRAINTS: readonly ConstraintKind[] = [
  "as_soon_as_possible",
  "as_late_as_possible",
  "must_start_on",
  "must_finish_on",
  "start_no_earlier_than",
  "start_no_later_than",
  "finish_no_earlier_than",
  "finish_no_later_than",
  "start_on",
  "finish_on",
];

function constraintKind(raw: number): ConstraintKind {
  return (raw >= 0 ? CONSTRAINTS[raw] : undefined) ?? { unknown: raw };
}

/**
 * Derives `parent` from document order and `OutlineLevel`, then sets
 * `summary` on every derived parent. A level that skips a level attaches to
 * the nearest shallower task and is reported as `unknown_value`.
 */
function deriveParents(tasks: TaskDraft[], nodes: Element[], ctx: Ctx): void {
  const stack: [number, number][] = [];
  for (const [index, task] of tasks.entries()) {
    const level = task.outline_level;
    if (level === undefined) continue;
    while (stack.length > 0 && stack[stack.length - 1]![0] >= level) stack.pop();
    if (task.id === 0 || level === 0) {
      stack.length = 0;
      continue;
    }
    const top = stack[stack.length - 1];
    if (top) {
      task.parent = top[1];
      if (top[0] + 1 < level) gap(nodes[index]!, task.id, ctx);
    } else if (level > 1) {
      gap(nodes[index]!, task.id, ctx);
    }
    stack.push([level, task.id]);
  }
  const parents = new Set(tasks.map((task) => task.parent));
  for (const task of tasks) if (parents.has(task.id)) task.summary = true;
}

function gap(node: Element, id: number, ctx: Ctx): void {
  ctx.report(
    "warning",
    "unknown_value",
    node,
    PATH,
    { task: id },
    mspdiKey("OutlineLevel"),
    "outline level skips a level; the task is attached to the nearest shallower task",
  );
}
