// Project properties: the simple children of the root `Project` element,
// Rust `formats/mspdi/project.rs`.

import { WEEK, type ProjectPropertiesDraft } from "../mpp/props.js";
import type { ScheduleFrom, TaskType } from "../types.js";
import type { MspdiCalendar } from "./calendar.js";
import type { Ctx } from "./context.js";
import type { Fields } from "./element.js";
import * as scalars from "./scalars.js";

/**
 * Reads the base properties. The project calendar is returned as the raw
 * `CalendarUID`, resolved by `resolveCalendar` once calendars and
 * resources are known.
 */
export function readProject(fields: Fields, ctx: Ctx): [ProjectPropertiesDraft, number | undefined] {
  const properties: ProjectPropertiesDraft = {
    guid: fields.parse("GUID", ctx, scalars.guid),
    title: fields.string("Title"),
    subject: fields.string("Subject"),
    author: fields.string("Author"),
    manager: fields.string("Manager"),
    company: fields.string("Company"),
    start: fields.date("StartDate", ctx),
    finish: fields.date("FinishDate", ctx),
    minutes_per_day: fields.parse("MinutesPerDay", ctx, scalars.number),
    minutes_per_week: fields.parse("MinutesPerWeek", ctx, scalars.number),
    days_per_month: fields.parse("DaysPerMonth", ctx, scalars.number),
    calendar: undefined,
    week_start: undefined,
    schedule_from: undefined,
    honor_constraints: undefined,
    default_task_type: undefined,
    extended: {},
  };
  properties.week_start = fields.parse("WeekStartDay", ctx, (text) => {
    const index = scalars.integer(text);
    return index === undefined || index < 0 ? undefined : WEEK[index];
  });
  const scheduleFrom = fields.integer("ScheduleFromStart", ctx);
  properties.schedule_from =
    scheduleFrom === undefined ? undefined : scheduleFromCode(scheduleFrom);
  if (typeof properties.schedule_from === "object") {
    fields.unknown("ScheduleFromStart", ctx, "unknown schedule-from value retained as a raw code");
  }
  // Project writes 0 when constraint dates are honored and reads 0 back as
  // honored, so the element is read inverted.
  properties.honor_constraints = fields.parse("HonorConstraints", ctx, (text) => {
    const value = scalars.boolean(text);
    return value === undefined ? undefined : !value;
  });
  const taskType = fields.integer("DefaultTaskType", ctx);
  properties.default_task_type = taskType === undefined ? undefined : taskTypeOf(taskType);
  if (typeof properties.default_task_type === "object") {
    fields.unknown("DefaultTaskType", ctx, "unknown task type retained as a raw code");
  }
  const calendar = fields.id("CalendarUID", ctx);
  return [properties, calendar];
}

function scheduleFromCode(raw: number): ScheduleFrom {
  return raw === 1 ? "start" : raw === 0 ? "finish" : { unknown: raw };
}

/**
 * Sets the project calendar when `CalendarUID` names a base calendar. `-1`
 * means none. A UID that names no calendar, or a resource or derived
 * calendar, leaves `calendar` absent with an `unknown_value` warning, and the
 * raw UID stays in `extended`.
 */
export function resolveCalendar(
  uid: number | undefined,
  calendars: readonly MspdiCalendar[],
  properties: ProjectPropertiesDraft,
  fields: Fields,
  ctx: Ctx,
): void {
  if (uid === undefined || uid === -1) return;
  const base = calendars.find(
    (calendar) => calendar.id === uid && calendar.base === undefined && calendar.resource === undefined,
  );
  if (base) {
    properties.calendar = uid;
  } else {
    fields.unknown(
      "CalendarUID",
      ctx,
      "project CalendarUID names no base calendar; the project calendar is left absent",
    );
    fields.keep("CalendarUID");
  }
}

export function taskTypeOf(raw: number): TaskType {
  return raw === 0 ? "fixed_units" : raw === 1 ? "fixed_duration" : raw === 2 ? "fixed_work" : { unknown: raw };
}
