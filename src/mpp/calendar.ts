// Calendars (§7).
//
// `TBkndCal` pairs a 12-byte identity tuple in `FixedData` with two variable
// payloads: type 1 is the calendar name and type 8 is the calendar definition —
// seven day records, then exceptions (§7.2), then work weeks (§7.3).
//
// Day inheritance is resolved here rather than left to the caller. A consumer
// cannot apply the §7.1 fallback itself, and every fixture's `Standard`
// calendar stores all seven days as "inherit", so an unresolved week would
// carry no working time at all. The stored flag is kept in
// `CalendarDay.inherited` so the resolution stays visible. The root of every
// chain is the project's default week (project property 37753736).

import { timeOfDay } from "../datetime.js";
import type { Diagnostics } from "../diagnostics.js";
import { Failure } from "../error.js";
import type {
  Calendar,
  CalendarDay,
  CalendarException,
  DateTime,
  DiagnosticCode,
  Extended,
  Producer,
  Recurrence,
  Weekday,
  WorkPeriod,
  WorkWeek,
} from "../types.js";
import type { Container } from "./cfb.js";
import { propertyKey } from "./generated/index.js";
import { nativeKey } from "./keys.js";
import { WEEK, type Props } from "./props.js";
import { date, EMPTY, guid, i32, u16, utf16 } from "./scalars.js";
import { compact, decodeMask, optionalStream } from "./shared.js";
import { fixedRecord, FixedMeta, VarMeta } from "./table.js";

const STORAGE = "   114/TBkndCal";
const META_ROW_WIDTH = 10;
const SECONDARY_META_ROW_WIDTH = 9;
const TUPLE_WIDTH = 12;
const GUID_RECORD_WIDTH = 48;
const NAME_KEY = 1;
const DEFINITION_KEY = 8;

const DAY_RECORD_WIDTH = 60;
const WEEK_WIDTH = DAY_RECORD_WIDTH * 7;
const DAY_PERIOD_STARTS = 8;
const DAY_PERIOD_DURATIONS = 20;
/** Five periods is the widest day a 60-byte record can describe. */
const MAX_DAY_PERIODS = 5;
/** Tenths of a minute in a day, where a start time wraps. */
const DAY_TENTHS = 14_400;

const EXCEPTION_RECORD_WIDTH = 92;
const EXCEPTION_PERIOD_STARTS = 20;
const EXCEPTION_PERIOD_DURATIONS = 32;

const WORK_WEEK_HEADER = 4;
const WORK_WEEK_TRAILER = 16;

/** A working interval as stored: both values in tenths of a minute. */
interface Period {
  start: number;
  length: number;
}

/** A day before its periods are rendered; resolution rewrites it in place. */
export interface Day {
  weekday: Weekday;
  inherited: boolean;
  working: boolean;
  periods: readonly Period[];
}

const PROPS_STREAM = "   114/Props";

/**
 * The built-in week used when the project default week (§7.1) is absent or
 * unusable: Monday through Friday working 08:00–12:00 and 13:00–17:00.
 */
const DEFAULT_PERIODS: readonly Period[] = [
  { start: 4_800, length: 2_400 },
  { start: 7_800, length: 2_400 },
];

export interface CalendarDraft {
  id: number;
  name: string | undefined;
  base: number | undefined;
  resource: number | undefined;
  guid: string | undefined;
  week: Day[];
  exceptions: CalendarException[];
  workWeeks: { name: string | undefined; from: DateTime; to: DateTime; week: Day[] }[];
}

export function readCalendars(
  container: Container,
  projectProps: Props,
  producer: Producer,
  xorMask: number,
  diagnostics: Diagnostics,
): Calendar[] {
  const stream = (name: string): string => `${STORAGE}/${name}`;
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
      `calendar metadata could not be read: ${meta.message}`,
    );
    return [];
  }

  const secondary = optionalStream(container, stream("Fixed2Meta"));
  const secondaryBytes = optionalStream(container, stream("Fixed2Data"));
  const secondaryData = secondaryBytes && decodeMask(secondaryBytes, xorMask);

  const varMetaBytes = optionalStream(container, stream("VarMeta"));
  let varMeta = varMetaBytes && VarMeta.parse(varMetaBytes);
  if (varMeta instanceof Failure) {
    diagnostics.simple(
      "error",
      "record_truncated",
      stream("VarMeta"),
      `calendar variable metadata could not be read: ${varMeta.message}`,
    );
    varMeta = undefined;
  }
  const varData = optionalStream(container, stream("Var2Data")) ?? EMPTY;

  const version = producer.version ?? 14;
  const parsedGuidMeta = secondary && FixedMeta.parse(secondary, SECONDARY_META_ROW_WIDTH);
  const guidMeta = parsedGuidMeta instanceof Failure ? undefined : parsedGuidMeta;

  const calendars: CalendarDraft[] = [];
  for (let index = 0; index < meta.rowCount; index += 1) {
    const record = fixedRecord(data, meta, index, TUPLE_WIDTH);
    if (!record || record.length < TUPLE_WIDTH) continue;
    const [id, base, resource] = tuple(record, version);
    // Calendar IDs are positive (§7); the leading rows are administrative.
    if (id <= 0) continue;
    const name = varMeta?.payload(varData, id, NAME_KEY);
    const definition = varMeta?.payload(varData, id, DEFINITION_KEY);
    const guidRecord =
      guidMeta && secondaryData
        ? fixedRecord(secondaryData, guidMeta, index, GUID_RECORD_WIDTH)
        : undefined;

    const calendar: CalendarDraft = {
      id,
      name: (name && utf16(name)) || undefined,
      base: base > 0 && base !== id ? base : undefined,
      // A resource calendar always has a base. A new Project 2013+ file
      // stores zero, not -1, in both columns of a base calendar.
      resource: resource >= 0 && base > 0 ? resource : undefined,
      guid: guidRecord && guid(guidRecord),
      week: storedWeek(definition ?? EMPTY),
      exceptions: [],
      workWeeks: [],
    };
    if (discardInvalidWeek(calendar.week)) {
      diagnostics.push({
        severity: "warning",
        code: "record_skipped",
        stream: stream("Var2Data"),
        entity: { calendar: id },
        message:
          "calendar default week has a day whose working times touch or overlap; " +
          "MS Project ignores the stored week, so every day is read as from base",
      });
    }
    if (definition) {
      const tail = definition.subarray(Math.min(WEEK_WIDTH, definition.length));
      const consumed = exceptions(tail, calendar.exceptions, diagnostics);
      workWeeks(
        tail.subarray(Math.min(consumed, tail.length)),
        version,
        calendar.workWeeks,
        stream("Var2Data"),
        diagnostics,
      );
    }
    if (varMeta) reportUndecodedKeys(varMeta, id, stream("Var2Data"), diagnostics);
    calendars.push(calendar);
  }

  resolveInheritance(calendars, projectDefaultWeek(projectProps, diagnostics));
  return calendars.map((calendar) => renderCalendar(calendar, {}));
}

/**
 * The output form of a resolved calendar draft, shared with the MSPDI
 * reader, whose calendars carry `extended` values (MPP calendars have none).
 */
export function renderCalendar(calendar: CalendarDraft, extended: Extended): Calendar {
  return compact<Calendar>({
    id: calendar.id,
    name: calendar.name,
    base: calendar.base,
    resource: calendar.resource,
    guid: calendar.guid,
    week: calendar.week.map(renderDay),
    // Empty collections are left out; `week` always has its seven days.
    exceptions: calendar.exceptions.length > 0 ? calendar.exceptions : undefined,
    work_weeks:
      calendar.workWeeks.length > 0
        ? calendar.workWeeks.map((workWeek) =>
            compact<WorkWeek>({
              name: workWeek.name,
              from: workWeek.from,
              to: workWeek.to,
              week: workWeek.week.map(renderDay),
            }),
          )
        : undefined,
    extended,
  });
}

/** Reads the three identity ints, whose order changed in Project 2013 (§7). */
export function tuple(record: Uint8Array, version: number): [number, number, number] {
  const value = (offset: number): number => i32(record, offset) ?? 0;
  return version > 14 ? [value(8), value(0), value(4)] : [value(0), value(4), value(8)];
}

/** Decodes the seven stored day records without resolving inheritance. */
function storedWeek(definition: Uint8Array): Day[] {
  return WEEK.map((weekday, index) => {
    const start = index * DAY_RECORD_WIDTH;
    if (start + DAY_RECORD_WIDTH > definition.length) {
      return { weekday, inherited: true, working: false, periods: [] };
    }
    const record = definition.subarray(start, start + DAY_RECORD_WIDTH);
    const inherited = u16(record, 0) !== 0;
    const count = Math.min(u16(record, 2) ?? 0, MAX_DAY_PERIODS);
    const stored = periods(record, count, DAY_PERIOD_STARTS, DAY_PERIOD_DURATIONS);
    return {
      weekday,
      inherited,
      working: !inherited && stored.length > 0,
      periods: inherited ? [] : stored,
    };
  });
}

/**
 * MS Project rejects working times where a period starts at or before the
 * end of the previous one (its dialog refuses to save them). On load it
 * ignores a default week containing such a day and treats all seven days as
 * from base (§7.1). Applies the same rule; returns whether the week was
 * discarded.
 */
function discardInvalidWeek(week: Day[]): boolean {
  const invalid = week.some(
    (day) =>
      !day.inherited &&
      day.periods.some((period, index) => {
        const previous = day.periods[index - 1];
        return previous !== undefined && period.start <= previous.start + previous.length;
      }),
  );
  if (invalid) {
    for (const day of week) {
      day.inherited = true;
      day.working = false;
      day.periods = [];
    }
  }
  return invalid;
}

/**
 * Reads `count` work periods from parallel start-time and duration arrays.
 * Durations occupy four bytes each; only the low short is interpreted (§7.1).
 * A start time wraps at 24 hours.
 */
function periods(record: Uint8Array, count: number, starts: number, durations: number): Period[] {
  const result: Period[] = [];
  for (let index = 0; index < count; index += 1) {
    const start = u16(record, starts + index * 2);
    const length = u16(record, durations + index * 4);
    if (start === undefined || length === undefined || length === 0) continue;
    result.push({ start: start % DAY_TENTHS, length });
  }
  return result;
}

const nextMultipleOfFour = (value: number): number => Math.ceil(value / 4) * 4;

/** A stored name: `length` bytes at `start`, absent when out of range or empty. */
function storedName(record: Uint8Array, start: number, length: number): string | undefined {
  if (start + length > record.length) return undefined;
  return utf16(record.subarray(start, start + length)) || undefined;
}

/** Decodes the exception section and returns how many bytes it consumed. */
function exceptions(
  tail: Uint8Array,
  target: CalendarException[],
  diagnostics: Diagnostics,
): number {
  const count = u16(tail, 0);
  if (count === undefined) return tail.length;
  let at = 4;
  for (let item = 0; item < count; item += 1) {
    if (at + EXCEPTION_RECORD_WIDTH > tail.length) {
      diagnostics.simple(
        "error",
        "record_truncated",
        `${STORAGE}/Var2Data`,
        "calendar exception record runs past its definition payload",
      );
      return tail.length;
    }
    const record = tail.subarray(at);
    const nameLength = Math.max(i32(record, 88) ?? 0, 0);
    const intervals = periods(
      record,
      Math.min(u16(record, 14) ?? 0, MAX_DAY_PERIODS),
      EXCEPTION_PERIOD_STARTS,
      EXCEPTION_PERIOD_DURATIONS,
    );
    const from = date(record, 0);
    const to = date(record, 2);
    if (from !== undefined && to !== undefined) {
      target.push(
        compact<CalendarException>({
          name: storedName(record, EXCEPTION_RECORD_WIDTH, nameLength),
          from,
          to,
          working: intervals.length > 0,
          periods: intervals.length > 0 ? intervals.map(renderPeriod) : undefined,
          occurrences: u16(record, 4) || undefined,
          recurrence: recurrence(record),
        }),
      );
    } else {
      diagnostics.simple(
        "warning",
        "record_skipped",
        `${STORAGE}/Var2Data`,
        "calendar exception has no usable date range",
      );
    }
    at += EXCEPTION_RECORD_WIDTH + nextMultipleOfFour(nameLength);
  }
  return at;
}

/**
 * Maps the weekday number the positional recurrences store, which runs from
 * 3 for Sunday to 9 for Saturday.
 */
const positionalWeekday = (value: number): Weekday | undefined => WEEK[value - 3];

/** Decodes the §7.2 recurrence selector and its four parameter bytes. */
export function recurrence(record: Uint8Array): Recurrence | undefined {
  const selector = u16(record, 72);
  if (selector === undefined) return undefined;
  const byte = (offset: number): number => record[offset] ?? 0;
  const frequency = (offset: number): number => u16(record, offset) ?? 0;
  // The stored month and ordinal are zero-based single bytes.
  const oneBased = (offset: number): number => Math.min(byte(offset) + 1, 255);
  const unknown: Recurrence = { unknown: { selector } };
  switch (selector) {
    case 1:
      return { daily: { frequency: 1 } };
    case 7:
      return { daily: { frequency: frequency(76) } };
    case 6:
      return {
        weekly: {
          frequency: frequency(78),
          weekdays: WEEK.filter((_, index) => (byte(76) & (1 << index)) !== 0),
        },
      };
    case 4:
      return { monthly_day: { frequency: frequency(78), day: byte(76) } };
    case 5: {
      const weekday = positionalWeekday(byte(77));
      return weekday === undefined
        ? unknown
        : { monthly_position: { frequency: frequency(78), ordinal: oneBased(76), weekday } };
    }
    case 2:
      return { yearly_day: { month: oneBased(76), day: byte(77) } };
    case 3: {
      const weekday = positionalWeekday(byte(78));
      return weekday === undefined
        ? unknown
        : { yearly_position: { month: oneBased(76), ordinal: oneBased(77), weekday } };
    }
    default:
      return unknown;
  }
}

/**
 * Decodes the §7.3 work-week section. Its four-byte header is the number of
 * work weeks that follow. A negative count, records that run out before the
 * count, or a full record left after it are reported as `count_mismatch`; a
 * record with an unreadable date is skipped. Only Project 2013+ saves cover
 * the layout, so older producers get one `unverified_layout` warning per
 * non-empty section.
 */
function workWeeks(
  tail: Uint8Array,
  version: number,
  target: CalendarDraft["workWeeks"],
  stream: string,
  diagnostics: Diagnostics,
): void {
  const count = i32(tail, 0);
  if (count === undefined) return;
  const records = tail.subarray(WORK_WEEK_HEADER);
  const warn = (code: DiagnosticCode, message: string): void =>
    diagnostics.simple("warning", code, stream, message);
  if (version <= 14 && (count !== 0 || records.length > 0)) {
    warn(
      "unverified_layout",
      "calendar work weeks for this producer version have no fixture coverage and are decoded from the specification",
    );
  }
  if (count < 0) {
    warn(
      "count_mismatch",
      "calendar work-week count is negative; the work-week records are not decoded",
    );
    return;
  }
  const recordWidth = WEEK_WIDTH + WORK_WEEK_TRAILER;
  let at = 0;
  for (let item = 0; item < count; item += 1) {
    if (at + recordWidth > records.length) {
      warn("count_mismatch", "calendar work-week records end before the stored work-week count");
      return;
    }
    const record = records.subarray(at);
    const nameLength = Math.max(i32(record, WEEK_WIDTH + 12) ?? 0, 0);
    at += recordWidth + nextMultipleOfFour(nameLength);
    const from = date(record, WEEK_WIDTH);
    const to = date(record, WEEK_WIDTH + 2);
    if (from === undefined || to === undefined) {
      warn("record_skipped", "calendar work week has no usable date range");
      continue;
    }
    target.push({
      name: storedName(record, recordWidth, nameLength),
      from,
      to,
      week: storedWeek(record),
    });
  }
  if (records.length - at >= recordWidth) {
    warn("count_mismatch", "calendar work-week records continue past the stored work-week count");
  }
}

/**
 * Reads the project default week, the root of every calendar's inheritance
 * chain (§7.1): project property 37753736 holds seven day records in the
 * calendar layout. An absent property means the built-in week. A property
 * shorter than seven records, or one with touching or overlapping periods,
 * is replaced by the built-in week; a day stored as default takes the
 * built-in day. Each of those is reported.
 */
function projectDefaultWeek(props: Props, diagnostics: Diagnostics): Day[] {
  const key = propertyKey("DEFAULT_CALENDAR_HOURS");
  const bytes = props.get(key);
  if (bytes === undefined) return builtinWeek();
  const warn = (code: DiagnosticCode, message: string): void =>
    diagnostics.push({
      severity: "warning",
      code,
      stream: PROPS_STREAM,
      offset: props.offset(key),
      entity: "project",
      field: nativeKey(key),
      message,
    });
  if (bytes.length < WEEK_WIDTH) {
    warn(
      "record_truncated",
      "project default week is shorter than seven day records; the built-in default week is used",
    );
    return builtinWeek();
  }
  const week = storedWeek(bytes);
  if (discardInvalidWeek(week)) {
    warn(
      "record_skipped",
      "project default week has a day whose working times touch or overlap; the built-in default week is used",
    );
    return builtinWeek();
  }
  if (week.some((day) => day.inherited)) {
    warn(
      "unknown_value",
      "project default week stores a day as default; the built-in day is used for it",
    );
    apply(week, builtinWeek());
  }
  return week;
}

/**
 * Replaces every inherited day with the day it resolves to: the base
 * calendar's day, or the `root` week (the project default week) at the top
 * of the chain.
 */
export function resolveInheritance(calendars: CalendarDraft[], root: readonly Day[]): void {
  const resolved = resolvedWeeks(calendars, root);
  for (const [index, calendar] of calendars.entries()) {
    const week = resolved[index]!;
    // A work week inherits from its own calendar's resolved week.
    for (const workWeek of calendar.workWeeks) apply(workWeek.week, week);
    calendar.week = week;
  }
}

/**
 * The resolved week of every calendar. An inherited day takes the first day
 * along the `base` chain that a calendar defines, or the `root` day when the
 * chain ends, names an absent calendar or the calendar itself, or comes back
 * to a calendar already on it (a cycle). Every calendar is resolved once and
 * without recursion, so the cost is linear in the number of calendars
 * however long the chains are.
 */
function resolvedWeeks(calendars: readonly CalendarDraft[], root: readonly Day[]): Day[][] {
  const index = new Map<number, number>();
  for (const [position, calendar] of calendars.entries()) {
    if (!index.has(calendar.id)) index.set(calendar.id, position);
  }
  const baseOf = (position: number): number | undefined => {
    const base = calendars[position]!.base;
    const found = base === undefined ? undefined : index.get(base);
    return found === position ? undefined : found;
  };
  const resolved: (Day[] | undefined)[] = new Array(calendars.length).fill(undefined);
  const onPath: boolean[] = new Array(calendars.length).fill(false);
  for (let start = 0; start < calendars.length; start += 1) {
    if (resolved[start]) continue;
    // Walk up to a resolved calendar, the top of the chain, or a cycle.
    const path = [start];
    onPath[start] = true;
    let tail = -1;
    for (;;) {
      const next = baseOf(path[path.length - 1]!);
      if (next === undefined) break;
      if (onPath[next]) {
        tail = path.indexOf(next);
        break;
      }
      if (resolved[next]) break;
      onPath[next] = true;
      path.push(next);
    }
    if (tail < 0) tail = path.length;
    else resolveCycle(calendars, path.slice(tail), root, resolved);
    for (let step = tail - 1; step >= 0; step -= 1) {
      const position = path[step]!;
      const week = copyWeek(calendars[position]!.week);
      const base = baseOf(position);
      apply(week, (base === undefined ? undefined : resolved[base]) ?? root);
      resolved[position] = week;
    }
    for (const position of path) onPath[position] = false;
  }
  return resolved.map((week) => week ?? []);
}

/**
 * Resolves the calendars of a cycle, given in chain order (each one's base
 * is the next, the last one's base is the first). A member's inherited day
 * is the first defined day after it around the cycle, else the root day.
 */
function resolveCycle(
  calendars: readonly CalendarDraft[],
  members: readonly number[],
  root: readonly Day[],
  resolved: (Day[] | undefined)[],
): void {
  const count = members.length;
  const sources: Day[][] = members.map(() => []);
  for (const weekday of WEEK) {
    const defined = (member: number): Day | undefined =>
      calendars[members[member]!]!.week.find((day) => day.weekday === weekday && !day.inherited);
    // Scanning the cycle twice, backwards, leaves in `next` the nearest
    // defined day after each member.
    let next: Day | undefined;
    for (let step = 2 * count - 1; step >= 0; step -= 1) {
      const member = step % count;
      if (step < count) {
        const day = next ?? root.find((item) => item.weekday === weekday);
        if (day) sources[member]!.push(day);
      }
      next = defined(member) ?? next;
    }
  }
  for (const [member, position] of members.entries()) {
    const week = copyWeek(calendars[position]!.week);
    apply(week, sources[member]!);
    resolved[position] = week;
  }
}

const copyWeek = (week: readonly Day[]): Day[] => week.map((day) => ({ ...day }));

function apply(week: Day[], source: readonly Day[]): void {
  for (const day of week) {
    if (!day.inherited) continue;
    const from = source.find((item) => item.weekday === day.weekday);
    if (from) {
      day.working = from.working;
      day.periods = from.periods;
    }
  }
}

export function builtinWeek(): Day[] {
  return WEEK.map((weekday) => {
    const working = weekday !== "sunday" && weekday !== "saturday";
    return { weekday, inherited: false, working, periods: working ? DEFAULT_PERIODS : [] };
  });
}

function renderDay(day: Day): CalendarDay {
  return compact<CalendarDay>({
    weekday: day.weekday,
    inherited: day.inherited,
    working: day.working,
    periods: day.periods.length > 0 ? day.periods.map(renderPeriod) : undefined,
  });
}

export function renderPeriod(period: Period): WorkPeriod {
  return {
    from: timeOfDay(period.start),
    duration: { raw: period.length, unit: "minutes", minutes: period.length / 10, estimated: false },
  };
}

/**
 * Calendars carry no field map, so a variable payload that is neither the name
 * nor the definition has no decodable meaning here and is reported rather than
 * invented into an extended field.
 */
function reportUndecodedKeys(
  meta: VarMeta,
  owner: number,
  stream: string,
  diagnostics: Diagnostics,
): void {
  for (const key of meta.keys(owner)) {
    if (key === NAME_KEY || key === DEFINITION_KEY) continue;
    diagnostics.simple(
      "info",
      "opaque_content",
      stream,
      `calendar variable payload type ${key} is not described by the format specification`,
    );
  }
}
