// Calendars: `Calendars/Calendar` with `WeekDays`, `Exceptions` and
// `WorkWeeks`, Rust `formats/mspdi/calendar.rs`.
//
// A base calendar lists the days it defines; a derived calendar lists only
// the days it overrides. Missing days are `inherited` and resolved with the
// MPP reader's resolution: a derived calendar's day from its base, a base
// calendar's day from the built-in week (MSPDI has no project default week),
// a work week's day from its own calendar.
//
// `WeekDay` entries with `DayType` 0 are the older exception form. They are
// read only when the calendar has no `Exceptions` element, because Project
// writes both for the same exceptions.
//
// A `BaseCalendarUID` that names the calendar itself or no calendar is read
// as a base calendar, as the MPP reader reads a self-reference, and is
// reported. A working time, exception, or work week that cannot be read is
// skipped with a `record_skipped` diagnostic.
//
// The readers return drafts: resources set `resource` on them afterwards,
// and `index.ts` renders them with the MPP reader's `renderCalendar`.

import { daysFromCivil } from "../datetime.js";
import { builtinWeek, renderPeriod, resolveInheritance, type CalendarDraft, type Day } from "../mpp/calendar.js";
import { WEEK } from "../mpp/props.js";
import { compact } from "../mpp/shared.js";
import type { CalendarException, DateTime, EntityRef, Extended, Recurrence, Weekday } from "../types.js";
import { uid, type Ctx } from "./context.js";
import { childText, children, Fields } from "./element.js";
import * as scalars from "./scalars.js";

const PATH = "Project/Calendars/Calendar";
const MINUTES_PER_DAY_TENTHS = 14_400;

type Period = Day["periods"][number];

/** A calendar before rendering, with the `extended` values of its element. */
export type MspdiCalendar = CalendarDraft & { extended: Extended };

const readUid = (node: Element): number | undefined => {
  const text = childText(node, "UID");
  return text === undefined ? undefined : scalars.i32(text);
};

export function readCalendars(containers: Element[], ctx: Ctx): MspdiCalendar[] {
  const nodes = containers.flatMap((container) => children(container, "Calendar"));
  const known = new Set<number>();
  for (const node of nodes) {
    const id = readUid(node);
    if (id !== undefined) known.add(id);
  }
  const calendars: MspdiCalendar[] = [];
  const seen = new Set<number>();
  for (const node of nodes) {
    const id = uid(node, PATH, "calendar", ctx);
    if (id === undefined) continue;
    if (seen.has(id)) {
      ctx.duplicate(node, PATH, { calendar: id }, "calendar");
      continue;
    }
    seen.add(id);
    calendars.push(readCalendar(node, id, known, ctx));
  }
  resolveInheritance(calendars, builtinWeek());
  return calendars;
}

function readCalendar(node: Element, id: number, known: ReadonlySet<number>, ctx: Ctx): MspdiCalendar {
  const entity: EntityRef = { calendar: id };
  const fields = Fields.collect(node, PATH, entity, ctx);
  fields.text("UID");
  const name = fields.string("Name");
  const guid = fields.parse("GUID", ctx, scalars.guid);
  const baseUid = fields.id("BaseCalendarUID", ctx);
  let base: number | undefined;
  if (baseUid === undefined || baseUid === -1) {
    base = undefined;
  } else if (baseUid !== id && known.has(baseUid)) {
    base = baseUid;
  } else {
    fields.unknown(
      "BaseCalendarUID",
      ctx,
      "BaseCalendarUID names no other calendar; the calendar is read as a base calendar",
    );
    fields.keep("BaseCalendarUID");
  }

  const weekDays = fields.nested("WeekDays").flatMap((container) => children(container, "WeekDay"));
  const dayPath = `${PATH}/WeekDays/WeekDay`;
  const week = readWeek(weekDays, (day) => weekday(day) !== undefined, dayPath, entity, ctx);
  const exceptionNodes = fields.nested("Exceptions");
  const exceptions: CalendarException[] = [];
  if (exceptionNodes.length === 0) {
    for (const day of weekDays) {
      const type = childText(day, "DayType");
      if (type === undefined || scalars.integer(type) !== 0) continue;
      const legacy = legacyException(day, dayPath, entity, ctx);
      if (legacy) exceptions.push(legacy);
    }
  } else {
    for (const exceptionNode of exceptionNodes.flatMap((container) => children(container, "Exception"))) {
      const read = readException(exceptionNode, entity, ctx);
      if (read) exceptions.push(read);
    }
  }
  const workWeeks: CalendarDraft["workWeeks"] = [];
  for (const workWeekNode of fields.nested("WorkWeeks").flatMap((container) => children(container, "WorkWeek"))) {
    const workWeek = readWorkWeek(workWeekNode, entity, ctx);
    if (workWeek) workWeeks.push(workWeek);
  }
  const extended = fields.finish(ctx);
  return { id, name, base, resource: undefined, guid, week, exceptions, workWeeks, extended };
}

/**
 * The seven days, Sunday first. A day the source does not list is
 * `inherited`, with no working time until resolution fills it in.
 */
function readWeek(
  days: readonly Element[],
  include: (day: Element) => boolean,
  path: string,
  entity: EntityRef,
  ctx: Ctx,
): Day[] {
  return WEEK.map((weekday_) => {
    const day = days.find((item) => include(item) && weekday(item) === weekday_);
    if (!day) return { weekday: weekday_, inherited: true, working: false, periods: [] };
    const found = periods(day, path, entity, ctx);
    return { weekday: weekday_, inherited: false, working: found.length > 0, periods: found };
  });
}

/** `DayType` 1–7 is Sunday–Saturday. */
function weekday(day: Element): Weekday | undefined {
  const text = childText(day, "DayType");
  const index = text === undefined ? undefined : scalars.integer(text);
  return index === undefined || index < 1 ? undefined : WEEK[index - 1];
}

/**
 * The working periods of a day or exception. A `DayWorking` other than `1`
 * has none. A `ToTime` at or before its `FromTime` ends on the next day. A
 * `WorkingTime` whose times cannot be read is skipped and reported.
 */
function periods(node: Element, path: string, entity: EntityRef, ctx: Ctx): Period[] {
  const working = childText(node, "DayWorking");
  if (working === undefined || scalars.boolean(working) !== true) return [];
  const timeOf = (time: Element, name: string): number | undefined => {
    const text = childText(time, name);
    return text === undefined ? undefined : scalars.timeTenths(text);
  };
  const result: Period[] = [];
  for (const time of children(node, "WorkingTimes").flatMap((times) => children(times, "WorkingTime"))) {
    const from = timeOf(time, "FromTime");
    const to = timeOf(time, "ToTime");
    if (from === undefined || to === undefined) {
      ctx.skipped(
        time,
        `${path}/WorkingTimes/WorkingTime`,
        entity,
        "working time has no readable FromTime or ToTime",
      );
      continue;
    }
    result.push({ start: from, length: to > from ? to - from : to + MINUTES_PER_DAY_TENTHS - from });
  }
  return result;
}

/** `TimePeriod/FromDate` and `ToDate`, as dates at midnight. */
function timePeriod(node: Element): [DateTime, DateTime] | undefined {
  const period = children(node, "TimePeriod")[0];
  if (!period) return undefined;
  const midnight = (name: string): DateTime | undefined => {
    const text = childText(period, name);
    const date = text === undefined ? undefined : scalars.dateTime(text);
    return date === undefined ? undefined : `${date.slice(0, 10)}T00:00:00`;
  };
  const from = midnight("FromDate");
  if (from === undefined) return undefined;
  const to = midnight("ToDate");
  return to === undefined ? undefined : [from, to];
}

/** An exception in its output form; empty periods are left out. */
function exception(
  name: string | undefined,
  from: DateTime,
  to: DateTime,
  found: readonly Period[],
  occurrences: number | undefined,
  recurrence: Recurrence | undefined,
): CalendarException {
  return compact<CalendarException>({
    name,
    from,
    to,
    working: found.length > 0,
    periods: found.length > 0 ? found.map(renderPeriod) : undefined,
    occurrences,
    recurrence,
  });
}

function readException(node: Element, entity: EntityRef, ctx: Ctx): CalendarException | undefined {
  const path = `${PATH}/Exceptions/Exception`;
  const range = timePeriod(node);
  if (!range) {
    ctx.skipped(node, path, entity, "calendar exception has no readable TimePeriod");
    return undefined;
  }
  const found = periods(node, path, entity, ctx);
  const pattern = recurrence(node);
  if (pattern !== undefined && "unknown" in pattern) {
    ctx.report(
      "warning",
      "unknown_value",
      node,
      path,
      entity,
      undefined,
      "calendar exception recurrence pattern is not recognized; its Type is kept as the selector",
    );
  }
  const count = childText(node, "Occurrences");
  const occurrences = count === undefined ? undefined : scalars.bounded(count, 0, 0xffff_ffff);
  return exception(childText(node, "Name"), range[0], range[1], found, occurrences, pattern);
}

/**
 * The recurrence from the exception `Type` and its pattern elements:
 *
 * | `Type` | Recurrence | Pattern |
 * | --- | --- | --- |
 * | 1 | `daily { 1 }` | none |
 * | 7 | `daily` | `Period` |
 * | 6 | `weekly` | `Period`, `DaysOfWeek` (bit mask, Sunday = 1) |
 * | 4 | `monthly_day` | `Period`, `MonthDay` |
 * | 5 | `monthly_position` | `Period`, `MonthPosition`, `MonthItem` |
 * | 2 | `yearly_day` | `Month`, `MonthDay` |
 * | 3 | `yearly_position` | `Month`, `MonthPosition`, `MonthItem` |
 *
 * `Month` is 0-based, `MonthPosition` 0–4 is ordinal 1–5 (5 = last), and
 * `MonthItem` 3–9 is Sunday–Saturday. A pattern that cannot be read keeps
 * the `Type` as an `unknown` selector.
 */
function recurrence(node: Element): Recurrence | undefined {
  const number = (name: string): number | undefined => {
    const text = childText(node, name);
    return text === undefined ? undefined : scalars.integer(text);
  };
  const selector = number("Type");
  if (selector === undefined) return undefined;
  const frequency = (): number | undefined => {
    const value = number("Period");
    // An absent or unreadable `Period` is 1, as in Rust.
    const parsed = value === undefined ? 1 : value >= 0 && value <= 0xffff_ffff ? value : undefined;
    return parsed !== undefined && parsed > 0 ? parsed : undefined;
  };
  const small = (name: string, min: number, max: number): number | undefined => {
    const value = number(name);
    return value !== undefined && value >= min && value <= max ? value : undefined;
  };
  const month = (): number | undefined => {
    const value = small("Month", 0, 11);
    return value === undefined ? undefined : value + 1;
  };
  const ordinal = (): number | undefined => {
    const value = small("MonthPosition", 0, 4);
    return value === undefined ? undefined : value + 1;
  };
  const item = (): Weekday | undefined => {
    const value = small("MonthItem", 3, 9);
    return value === undefined ? undefined : WEEK[value - 3];
  };
  let decoded: Recurrence | undefined;
  switch (selector) {
    case 1:
      decoded = { daily: { frequency: 1 } };
      break;
    case 7: {
      const every = frequency();
      decoded = every === undefined ? undefined : { daily: { frequency: every } };
      break;
    }
    case 6: {
      const every = frequency();
      const mask = small("DaysOfWeek", 1, 0x7f);
      decoded =
        every === undefined || mask === undefined
          ? undefined
          : { weekly: { frequency: every, weekdays: WEEK.filter((_, index) => (mask & (1 << index)) !== 0) } };
      break;
    }
    case 4: {
      const every = frequency();
      const day = small("MonthDay", 1, 31);
      decoded = every === undefined || day === undefined ? undefined : { monthly_day: { frequency: every, day } };
      break;
    }
    case 5: {
      const every = frequency();
      const position = ordinal();
      const weekday_ = item();
      decoded =
        every === undefined || position === undefined || weekday_ === undefined
          ? undefined
          : { monthly_position: { frequency: every, ordinal: position, weekday: weekday_ } };
      break;
    }
    case 2: {
      const which = month();
      const day = small("MonthDay", 1, 31);
      decoded = which === undefined || day === undefined ? undefined : { yearly_day: { month: which, day } };
      break;
    }
    case 3: {
      const which = month();
      const position = ordinal();
      const weekday_ = item();
      decoded =
        which === undefined || position === undefined || weekday_ === undefined
          ? undefined
          : { yearly_position: { month: which, ordinal: position, weekday: weekday_ } };
      break;
    }
    default:
      decoded = undefined;
  }
  return decoded ?? { unknown: { selector } };
}

/**
 * A `WeekDay` with `DayType` 0: a plain exception over its `TimePeriod`,
 * with one occurrence per day.
 */
function legacyException(day: Element, path: string, entity: EntityRef, ctx: Ctx): CalendarException | undefined {
  const range = timePeriod(day);
  if (!range) {
    ctx.skipped(day, path, entity, "calendar exception (WeekDay with DayType 0) has no readable TimePeriod");
    return undefined;
  }
  const [from, to] = range;
  const civil = (date: DateTime): number =>
    daysFromCivil(Number(date.slice(0, 4)), Number(date.slice(5, 7)), Number(date.slice(8, 10)));
  const days = civil(to) - civil(from) + 1;
  const found = periods(day, path, entity, ctx);
  const occurrences = days > 0 && days <= 0xffff_ffff ? days : undefined;
  return exception(undefined, from, to, found, occurrences, { daily: { frequency: 1 } });
}

function readWorkWeek(node: Element, entity: EntityRef, ctx: Ctx): CalendarDraft["workWeeks"][number] | undefined {
  const path = `${PATH}/WorkWeeks/WorkWeek`;
  const range = timePeriod(node);
  if (!range) {
    ctx.skipped(node, path, entity, "work week has no readable TimePeriod");
    return undefined;
  }
  const days = children(node, "WeekDays").flatMap((container) => children(container, "WeekDay"));
  return {
    name: childText(node, "Name"),
    from: range[0],
    to: range[1],
    week: readWeek(days, () => true, `${path}/WeekDays/WeekDay`, entity, ctx),
  };
}
