// Calendars, `mpp-14.md` §7.
//
// `TBkndCal` pairs a 12-byte identity tuple in `FixedData` with two variable
// payloads: type 1 is the calendar name and type 8 is the calendar definition —
// seven day records, then exceptions (§7.2), then work weeks (§7.3).
//
// Day inheritance is resolved here rather than left to the caller. A consumer
// cannot apply the §7.1 fallback itself, and every fixture's `Standard`
// calendar stores all seven days as "inherit", so an unresolved week would
// carry no working time at all. The stored flag is kept in
// `CalendarDay.inherited` so the resolution stays visible.

import { timeOfDay } from "../datetime.js";
import type { Diagnostics } from "../diagnostics.js";
import { Failure } from "../error.js";
import type {
  Calendar,
  CalendarDay,
  CalendarException,
  DateTime,
  DiagnosticCode,
  Producer,
  Recurrence,
  Weekday,
  WorkPeriod,
  WorkWeek,
} from "../types.js";
import type { Container } from "./cfb.js";
import { WEEK } from "./props.js";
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
interface Day {
  weekday: Weekday;
  inherited: boolean;
  working: boolean;
  periods: readonly Period[];
}

/**
 * The built-in week a base calendar falls back to (§7.1): Monday through
 * Friday working 08:00–12:00 and 13:00–17:00.
 */
const DEFAULT_PERIODS: readonly Period[] = [
  { start: 4_800, length: 2_400 },
  { start: 7_800, length: 2_400 },
];

interface CalendarDraft {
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
      resource: resource >= 0 ? resource : undefined,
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

  resolveInheritance(calendars);
  return calendars.map((calendar) =>
    compact<Calendar>({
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
      extended: {},
    }),
  );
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
 * Replaces every inherited day with the day it resolves to: the base
 * calendar's day, or the built-in default week at the root of the chain.
 */
function resolveInheritance(calendars: CalendarDraft[]): void {
  const resolved = calendars.map((_, index) => resolveWeek(calendars, index, calendars.length));
  for (const [index, calendar] of calendars.entries()) {
    const week = resolved[index]!;
    // A work week inherits from its own calendar's resolved week.
    for (const workWeek of calendar.workWeeks) apply(workWeek.week, week);
    calendar.week = week;
  }
}

/** Resolves one calendar's week along its base chain; `depth` stops a cycle. */
function resolveWeek(calendars: readonly CalendarDraft[], index: number, depth: number): Day[] {
  const calendar = calendars[index]!;
  const week = calendar.week.map((day) => ({ ...day }));
  let source: readonly Day[] | undefined;
  if (depth > 0 && calendar.base !== undefined) {
    const position = calendars.findIndex((item) => item.id === calendar.base);
    if (position >= 0 && position !== index) {
      source = resolveWeek(calendars, position, depth - 1);
    }
  }
  apply(week, source ?? defaultWeek());
  return week;
}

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

function defaultWeek(): Day[] {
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

function renderPeriod(period: Period): WorkPeriod {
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
