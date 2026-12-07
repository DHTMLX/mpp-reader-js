// Calendar decoding on synthetic `TBkndCal` streams: day inheritance, the
// discarded default week, exceptions with their recurrences, and work weeks.

import { describe, expect, it } from "vitest";
import { readCalendars, recurrence, tuple } from "../src/mpp/calendar.js";
import type { Calendar, Diagnostic } from "../src/types.js";
import {
  concat,
  Diagnostics,
  fixedMeta,
  MemoryContainer,
  nextMultipleOfFour,
  put,
  resize,
  u16le,
  u32le,
  utf16z,
  variableStreams,
  zeros,
} from "./helpers.js";

const STORAGE = "   114/TBkndCal";
const DAY_RECORD_WIDTH = 60;
const WEEK_WIDTH = DAY_RECORD_WIDTH * 7;
const EXCEPTION_RECORD_WIDTH = 92;
const NAME_KEY = 1;
const DEFINITION_KEY = 8;

/** A day record: the "from base" flag, then `[start, length]` periods in tenths of a minute. */
function dayRecord(fromBase: number, periods: readonly (readonly [number, number])[]): Uint8Array {
  const record = zeros(DAY_RECORD_WIDTH);
  put(record, 0, u16le(fromBase));
  put(record, 2, u16le(periods.length));
  for (const [index, [start, length]] of periods.entries()) {
    put(record, 8 + index * 2, u16le(start));
    put(record, 20 + index * 4, u16le(length));
  }
  return record;
}

/** Seven day records that all carry the same "from base" flag and no periods. */
const week = (fromBase: number): Uint8Array =>
  concat(...Array.from({ length: 7 }, () => dayRecord(fromBase, [])));

function exceptionRecord(selector: number, parameters: readonly number[], name: string): Uint8Array {
  const encoded = utf16z(name);
  const record = zeros(EXCEPTION_RECORD_WIDTH + nextMultipleOfFour(encoded.length));
  put(record, 0, u16le(15_598));
  put(record, 2, u16le(15_599));
  put(record, 4, u16le(2));
  put(record, 72, u16le(selector));
  put(record, 76, parameters);
  put(record, 88, u32le(encoded.length));
  return put(record, EXCEPTION_RECORD_WIDTH, encoded);
}

const exceptionSection = (records: readonly Uint8Array[]): Uint8Array =>
  concat(u16le(records.length), zeros(2), ...records);

interface Source {
  id: number;
  base?: number;
  resource?: number;
  name?: string;
  definition?: Uint8Array;
}

function decode(
  sources: readonly Source[],
  version = 14,
): { calendars: Calendar[]; diagnostics: Diagnostic[] } {
  const records = sources.map((source) => {
    const [id, base, resource] = [source.id, source.base ?? 0, source.resource ?? -1];
    // The identity tuple changed order in Project 2013.
    const order = version > 14 ? [base, resource, id] : [id, base, resource];
    return concat(...order.map(u32le));
  });
  const variable = variableStreams(
    sources.flatMap((source) => [
      ...(source.name === undefined
        ? []
        : [{ owner: source.id, key: NAME_KEY, payload: utf16z(source.name) }]),
      ...(source.definition === undefined
        ? []
        : [{ owner: source.id, key: DEFINITION_KEY, payload: source.definition }]),
    ]),
  );
  const container = new MemoryContainer(
    new Map([
      [`${STORAGE}/FixedMeta`, fixedMeta(records.map((_, index) => ({ offset: index * 12 })), 10)],
      [`${STORAGE}/FixedData`, concat(...records)],
      [`${STORAGE}/VarMeta`, variable.meta],
      [`${STORAGE}/Var2Data`, variable.data],
    ]),
  );
  const diagnostics = new Diagnostics();
  const calendars = readCalendars(container, { application: "test", version }, 0, diagnostics);
  return { calendars, diagnostics: diagnostics.finish() };
}

const single = (definition: Uint8Array, version = 14) => {
  const { calendars, diagnostics } = decode([{ id: 1, definition }], version);
  return { calendar: calendars[0]!, diagnostics };
};

describe("stored week", () => {
  it("separates inheritance from non-working days", () => {
    const { calendar } = single(
      concat(dayRecord(1, []), dayRecord(0, []), dayRecord(0, [[4_800, 2_400]])),
    );
    const [sunday, monday, tuesday] = calendar.week;
    expect(calendar.week).toHaveLength(7);
    expect(sunday).toEqual({ weekday: "sunday", inherited: true, working: false });
    expect(monday).toEqual({ weekday: "monday", inherited: false, working: false });
    expect(tuesday).toEqual({
      weekday: "tuesday",
      inherited: false,
      working: true,
      periods: [
        { from: "08:00:00", duration: { raw: 2_400, unit: "minutes", minutes: 240, estimated: false } },
      ],
    });
    // A definition shorter than seven records leaves the rest inheriting.
    expect(calendar.week[6]!.inherited).toBe(true);
  });

  it("wraps a start time past midnight", () => {
    const { calendar } = single(dayRecord(0, [[15_000, 600]]));
    expect(calendar.week[0]!.periods![0]!.from).toBe("01:00:00");
  });

  /** 08:00–12:00 then a second period on Friday; Monday keeps its own hours. */
  const weekWithFridaySecondPeriod = (secondStart: number): Uint8Array =>
    concat(
      dayRecord(1, []),
      dayRecord(0, [[4_200, 2_400]]),
      dayRecord(1, []),
      dayRecord(1, []),
      dayRecord(1, []),
      dayRecord(0, [
        [4_800, 2_400],
        [secondStart, 600],
      ]),
      dayRecord(1, []),
    );

  // 12:00 touches the 12:00 end; 11:30 overlaps it.
  it.each([7_200, 6_900])("discards the whole week when periods touch or overlap (%i)", (start) => {
    const { calendar, diagnostics } = single(weekWithFridaySecondPeriod(start));
    expect(calendar.week.every((day) => day.inherited)).toBe(true);
    // Monday's own 07:00 start is gone: every day now follows the built-in week.
    expect(calendar.week[1]!.periods!.map((period) => period.from)).toEqual([
      "08:00:00",
      "13:00:00",
    ]);
    expect(calendar.week[5]!.periods).toHaveLength(2);
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({
      severity: "warning",
      code: "record_skipped",
      stream: `${STORAGE}/Var2Data`,
      entity: { calendar: 1 },
    });
  });

  it("keeps the stored week when periods are separated", () => {
    // 12:30 leaves a gap after 12:00.
    const { calendar, diagnostics } = single(weekWithFridaySecondPeriod(7_500));
    expect(diagnostics).toEqual([]);
    expect(calendar.week[1]).toMatchObject({ inherited: false, working: true });
    expect(calendar.week[1]!.periods!.map((period) => period.from)).toEqual(["07:00:00"]);
    expect(calendar.week[5]!.periods!.map((period) => period.from)).toEqual([
      "08:00:00",
      "12:30:00",
    ]);
  });
});

describe("inheritance", () => {
  it("resolves through a base chain", () => {
    const base = concat(dayRecord(0, []), dayRecord(0, [[5_400, 3_000]]), week(0).subarray(120));
    const { calendars } = decode([
      { id: 1, name: "Base", definition: base },
      { id: 2, base: 1, name: "Derived", definition: week(1) },
      { id: 3, base: 2, resource: 5, definition: week(1) },
    ]);
    expect(calendars.map((calendar) => calendar.id)).toEqual([1, 2, 3]);
    expect(calendars[0]).toMatchObject({ name: "Base" });
    expect("base" in calendars[0]!).toBe(false);
    expect("resource" in calendars[0]!).toBe(false);
    expect(calendars[1]).toMatchObject({ name: "Derived", base: 1 });
    expect(calendars[2]).toMatchObject({ base: 2, resource: 5 });
    for (const derived of calendars.slice(1)) {
      const monday = derived.week[1]!;
      expect(monday.inherited).toBe(true);
      expect(monday.working).toBe(true);
      expect(monday.periods).toEqual([
        { from: "09:00:00", duration: { raw: 3_000, unit: "minutes", minutes: 300, estimated: false } },
      ]);
      // The base stores Tuesday as its own non-working day.
      expect(derived.week[2]).toEqual({ weekday: "tuesday", inherited: true, working: false });
    }
  });

  it("gives each resolved day its own period objects", () => {
    const { calendars } = decode([
      { id: 1, definition: week(1) },
      { id: 2, base: 1, definition: week(1) },
    ]);
    const [first, second] = [calendars[0]!.week[1]!.periods!, calendars[1]!.week[1]!.periods!];
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(first[0]).not.toBe(second[0]);
    expect(first[0]!.duration).not.toBe(calendars[0]!.week[2]!.periods![0]!.duration);
  });

  it("survives a base cycle", () => {
    const { calendars } = decode([
      { id: 1, base: 2, definition: week(1) },
      { id: 2, base: 1, definition: week(1) },
    ]);
    expect(calendars).toHaveLength(2);
    expect(calendars.every((calendar) => calendar.week.length === 7)).toBe(true);
    expect(calendars[0]!.week[1]!.working).toBe(true);
  });

  it("falls back to the built-in week for a base calendar", () => {
    const { calendar } = single(week(1));
    expect(calendar.week.map((day) => day.working)).toEqual([
      false,
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
    expect(calendar.week[1]!.periods!.map((period) => [period.from, period.duration.minutes])).toEqual(
      [
        ["08:00:00", 240],
        ["13:00:00", 240],
      ],
    );
    expect("periods" in calendar.week[0]!).toBe(false);
  });

  it("skips administrative rows and reports undescribed payloads", () => {
    const { calendars, diagnostics } = decode([{ id: -1 }, { id: 0 }, { id: 4, name: "Kept" }]);
    expect(calendars.map((calendar) => calendar.id)).toEqual([4]);
    expect(calendars[0]).not.toHaveProperty("exceptions");
    expect(calendars[0]).not.toHaveProperty("work_weeks");
    expect(calendars[0]!.extended).toEqual({});
    expect(diagnostics).toEqual([]);
  });
});

describe("exceptions", () => {
  it("reads names past their padded area", () => {
    const records = [
      exceptionRecord(1, [0, 0, 0, 0], "Company Holiday"),
      exceptionRecord(7, [3, 0, 0, 0], "Every third day"),
    ];
    const { calendar, diagnostics } = single(concat(week(0), exceptionSection(records)), 16);
    expect(diagnostics).toEqual([]);
    expect(calendar.exceptions).toEqual([
      {
        name: "Company Holiday",
        from: "2026-09-14T00:00:00",
        to: "2026-09-15T00:00:00",
        working: false,
        occurrences: 2,
        recurrence: { daily: { frequency: 1 } },
      },
      {
        name: "Every third day",
        from: "2026-09-14T00:00:00",
        to: "2026-09-15T00:00:00",
        working: false,
        occurrences: 2,
        recurrence: { daily: { frequency: 3 } },
      },
    ]);
  });

  it("reports a truncated exception rather than reading past it", () => {
    const tail = exceptionSection([exceptionRecord(1, [0, 0, 0, 0], "Holiday")]).subarray(0, 40);
    const { calendar, diagnostics } = single(concat(week(0), tail), 16);
    expect(calendar.exceptions).toBeUndefined();
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]).toMatchObject({ severity: "error", code: "record_truncated" });
  });

  it("decodes every recurrence selector to its semantic form", () => {
    const cases = [
      [1, [0, 0, 0, 0], { daily: { frequency: 1 } }],
      [7, [5, 0, 0, 0], { daily: { frequency: 5 } }],
      [6, [0x2a, 0, 2, 0], { weekly: { frequency: 2, weekdays: ["monday", "wednesday", "friday"] } }],
      [4, [15, 0, 3, 0], { monthly_day: { frequency: 3, day: 15 } }],
      [5, [1, 5, 2, 0], { monthly_position: { frequency: 2, ordinal: 2, weekday: "tuesday" } }],
      [2, [11, 25, 0, 0], { yearly_day: { month: 12, day: 25 } }],
      [3, [10, 3, 6, 0], { yearly_position: { month: 11, ordinal: 4, weekday: "wednesday" } }],
      // A weekday number outside Sunday through Saturday, and an unlisted selector.
      [5, [1, 0, 2, 0], { unknown: { selector: 5 } }],
      [9, [0, 0, 0, 0], { unknown: { selector: 9 } }],
    ] as const;
    for (const [selector, parameters, expected] of cases) {
      expect(recurrence(exceptionRecord(selector, parameters, "x"))).toEqual(expected);
    }
  });
});

describe("identity", () => {
  it("moves the calendar identity in the Project 2013 tuple order", () => {
    const record = concat(u32le(7), u32le(3), u32le(9));
    expect(tuple(record, 14)).toEqual([7, 3, 9]);
    expect(tuple(record, 15)).toEqual([9, 7, 3]);
  });
});

describe("work weeks", () => {
  /** One work-week record named "Ramp up", starting on stored day `from`. */
  function workWeekRecord(from: number): Uint8Array {
    const name = utf16z("Ramp up");
    const trailer = zeros(16);
    put(trailer, 0, u16le(from));
    put(trailer, 2, u16le(15_605));
    put(trailer, 12, u32le(name.length));
    return concat(
      resize(dayRecord(0, [[4_800, 4_800]]), WEEK_WIDTH),
      trailer,
      resize(name, nextMultipleOfFour(name.length)),
    );
  }

  const section = (count: number, records: number): Uint8Array =>
    concat(u32le(count), ...Array.from({ length: records }, () => workWeekRecord(15_598)));

  /** A definition with an inheriting week, no exceptions, then the section. */
  const decodeSection = (tail: Uint8Array, version: number) => {
    const { calendar, diagnostics } = single(concat(week(1), exceptionSection([]), tail), version);
    return { workWeeks: calendar.work_weeks ?? [], diagnostics };
  };

  const codes = (diagnostics: readonly Diagnostic[]): string[] =>
    diagnostics.map((diagnostic) => diagnostic.code);

  it.each([
    [14, true],
    [16, false],
  ])("decodes work weeks, flagged as unverified before Project 2013 (%i)", (version, flagged) => {
    const { workWeeks, diagnostics } = decodeSection(section(2, 2), version);
    expect(workWeeks).toHaveLength(2);
    expect(workWeeks[0]).toMatchObject({
      name: "Ramp up",
      from: "2026-09-14T00:00:00",
      to: "2026-09-21T00:00:00",
    });
    expect(workWeeks[0]!.week[0]!.periods).toHaveLength(1);
    // The days the work week leaves to its calendar resolve to that calendar's week.
    expect(workWeeks[0]!.week[1]).toMatchObject({ inherited: false, working: false });
    expect(diagnostics).toHaveLength(flagged ? 1 : 0);
    if (flagged) {
      // Once per section, not once per record.
      expect(diagnostics[0]).toMatchObject({
        severity: "warning",
        code: "unverified_layout",
        occurrences: 1,
      });
    }
  });

  it("resolves a work week's inherited days against its own calendar", () => {
    const record = concat(
      resize(concat(dayRecord(1, []), dayRecord(1, [])), WEEK_WIDTH),
      put(put(zeros(16), 0, u16le(15_598)), 2, u16le(15_605)),
    );
    const { workWeeks } = decodeSection(concat(u32le(1), record), 16);
    expect(workWeeks[0]).not.toHaveProperty("name");
    expect(workWeeks[0]!.week[0]).toEqual({ weekday: "sunday", inherited: true, working: false });
    expect(workWeeks[0]!.week[1]).toMatchObject({ inherited: true, working: true });
    expect(workWeeks[0]!.week[1]!.periods).toHaveLength(2);
  });

  it.each([14, 16])("is silent for an empty section (%i)", (version) => {
    const { workWeeks, diagnostics } = decodeSection(section(0, 0), version);
    expect(workWeeks).toEqual([]);
    expect(diagnostics).toEqual([]);
  });

  it("reports records running out before the count", () => {
    const { workWeeks, diagnostics } = decodeSection(section(2, 1), 16);
    expect(workWeeks).toHaveLength(1);
    expect(codes(diagnostics)).toEqual(["count_mismatch"]);
  });

  it.each([0, 1])("reports records left after the count (%i)", (count) => {
    const { workWeeks, diagnostics } = decodeSection(section(count, 2), 16);
    expect(workWeeks).toHaveLength(count);
    expect(codes(diagnostics)).toEqual(["count_mismatch"]);
  });

  it("reports a negative count", () => {
    const { workWeeks, diagnostics } = decodeSection(section(-1, 1), 16);
    expect(workWeeks).toEqual([]);
    expect(codes(diagnostics)).toEqual(["count_mismatch"]);
  });

  it("skips a record with an unreadable date and decodes the rest", () => {
    const tail = concat(u32le(2), workWeekRecord(0xffff), workWeekRecord(15_598));
    const { workWeeks, diagnostics } = decodeSection(tail, 16);
    expect(workWeeks).toHaveLength(1);
    expect(workWeeks[0]!.name).toBe("Ramp up");
    expect(codes(diagnostics)).toEqual(["record_skipped"]);
  });
});
