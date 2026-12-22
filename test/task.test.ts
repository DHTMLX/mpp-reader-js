// The task row rules on synthetic `TBkndTask` streams: administrative,
// deleted and duplicate rows, parent clean-up and display order, none of
// which the fixtures exercise.

import { describe, expect, it } from "vitest";
import { FieldMap, TASK } from "../src/mpp/fieldmap.js";
import { Props } from "../src/mpp/props.js";
import { readTasks } from "../src/mpp/task.js";
import type { Diagnostic, Task } from "../src/types.js";
import {
  concat,
  Diagnostics,
  fixedMeta,
  MemoryContainer,
  put,
  u16le,
  u32le,
  utf16z,
  variableStreams,
  zeros,
} from "./helpers.js";

const STORAGE = "   114/TBkndTask";
const PRIMARY_META_ROW_WIDTH = 47;
const SECONDARY_META_ROW_WIDTH = 92;
const SECONDARY_RECORD_WIDTH = 64;
const ADMINISTRATIVE_ROWS = 3;
/** Metadata flags of the primary row. */
const DELETED = 0x02;
const PREFERRED = 0x04;

// With no field map in the project properties the built-in fallback applies.
const FALLBACK = FieldMap.forEntity(Props.empty(), TASK);
const RECORD_WIDTH = FALLBACK.maximum(0);
const offsetOf = (name: string): number => FALLBACK.get(name)!.at;
const NAME_KEY = offsetOf("NAME");

interface Row {
  id: number;
  flags?: number;
  displayId?: number;
  parent?: number;
  name?: string;
  /** The display-order key of the secondary record. */
  order?: number;
  /** Byte +8 of the secondary metadata row: scheduling and active bits. */
  secondaryFlags?: number;
  /** The FIXED_COST_ACCRUAL code. */
  accrual?: number;
  /** Whether the row owns variable data (a name payload). */
  owned?: boolean;
  /** Where the row's record starts, when not its natural slot. */
  offset?: number;
}

function decode(
  rows: readonly Row[],
  { secondary = false, version = 14 } = {},
): { tasks: Task[]; diagnostics: Diagnostic[] } {
  // Three administrative rows precede the tasks.
  const all: Row[] = [...Array.from({ length: ADMINISTRATIVE_ROWS }, () => ({ id: 0 })), ...rows];
  const primary = zeros(all.length * RECORD_WIDTH);
  const secondaryData = zeros(all.length * SECONDARY_RECORD_WIDTH);
  for (const [index, row] of all.entries()) {
    const at = index * RECORD_WIDTH;
    put(primary, at + offsetOf("UNIQUE_ID"), u32le(row.id));
    put(primary, at + offsetOf("ID"), u32le(row.displayId ?? row.id));
    put(primary, at + offsetOf("PARENT_TASK_UNIQUE_ID"), u32le(row.parent ?? 0));
    put(primary, at + offsetOf("FIXED_COST_ACCRUAL"), u16le(row.accrual ?? 3));
    // A date, so the row is not taken for a null placeholder.
    put(primary, at + offsetOf("SCHEDULED_START"), concat(u16le(4_800), u16le(15_598)));
    put(secondaryData, index * SECONDARY_RECORD_WIDTH + 16, u32le(row.order ?? index));
  }
  const variable = variableStreams(
    rows
      .filter((row) => row.owned !== false)
      .map((row) => ({ owner: row.id, key: NAME_KEY, payload: utf16z(row.name ?? `Task ${row.id}`) })),
  );
  const streams = new Map([
    [
      `${STORAGE}/FixedMeta`,
      fixedMeta(
        all.map((row, index) => ({ flags: row.flags, offset: row.offset ?? index * RECORD_WIDTH })),
        PRIMARY_META_ROW_WIDTH,
      ),
    ],
    [`${STORAGE}/FixedData`, primary],
    [`${STORAGE}/VarMeta`, variable.meta],
    [`${STORAGE}/Var2Data`, variable.data],
  ]);
  if (secondary) {
    const meta = fixedMeta(
      all.map((_, index) => ({ offset: index * SECONDARY_RECORD_WIDTH })),
      SECONDARY_META_ROW_WIDTH,
    );
    for (const [index, row] of all.entries()) {
      meta[16 + index * SECONDARY_META_ROW_WIDTH + 8] = row.secondaryFlags ?? 0;
    }
    streams.set(`${STORAGE}/Fixed2Meta`, meta);
    streams.set(`${STORAGE}/Fixed2Data`, secondaryData);
  }
  const diagnostics = new Diagnostics();
  const tasks = readTasks(
    new MemoryContainer(streams),
    Props.empty(),
    { application: "test", version },
    0,
    { preserveUnknownFields: false, includeCustomFlags: false },
    diagnostics,
  );
  return { tasks, diagnostics: diagnostics.finish() };
}

const ids = (tasks: readonly Task[]): number[] => tasks.map((task) => task.id);

const withCode = (diagnostics: readonly Diagnostic[], code: string): Diagnostic[] =>
  diagnostics.filter((item) => item.code === code);

describe("task rows", () => {
  it("skips the administrative rows and decodes the rest in row order", () => {
    const { tasks, diagnostics } = decode([{ id: 1 }, { id: 2, parent: 1 }, { id: 3, parent: 9 }]);
    expect(ids(tasks)).toEqual([1, 2, 3]);
    expect(tasks.map((task) => task.name)).toEqual(["Task 1", "Task 2", "Task 3"]);
    expect(tasks.every((task) => task.start === "2026-09-14T08:00:00")).toBe(true);
    // A parent the file does not contain is dropped.
    expect(tasks.map((task) => task.parent)).toEqual([undefined, 1, undefined]);
    // Only a task with children is a summary, and only a summary is "open".
    expect(tasks.map((task) => [task.summary, task.open])).toEqual([
      [true, true],
      [undefined, undefined],
      [undefined, undefined],
    ]);
    // Without secondary metadata the scheduling mode is not known.
    expect(tasks.every((task) => !("scheduling" in task) && !("active" in task))).toBe(true);
    expect(diagnostics.slice(0, 2).map((item) => [item.severity, item.code])).toEqual([
      ["warning", "fallback_field_map"],
      ["error", "record_truncated"],
    ]);
    expect(diagnostics[1]!.message).toBe("task secondary metadata and data streams are absent");
    // The zero-filled records carry unit code 0, which names no duration unit.
    expect(diagnostics.slice(2).map((item) => [item.code, item.message, item.occurrences])).toEqual(
      ["SCHEDULED_DURATION", "LEVELING_DELAY"].map(() => [
        "unknown_value",
        "unknown duration unit retained as a raw code",
        3,
      ]),
    );
  });

  it("retains and reports an unknown fixed cost accrual", () => {
    const { tasks, diagnostics } = decode([{ id: 1, accrual: 2 }, { id: 2, accrual: 9 }]);
    expect(tasks.map((task) => task.fixed_cost_accrual)).toEqual(["end", { unknown: 9 }]);
    expect(
      diagnostics.filter((item) => item.field === FALLBACK.get("FIXED_COST_ACCRUAL")!.key),
    ).toMatchObject([{ severity: "warning", code: "unknown_value", entity: { task: 2 } }]);
  });

  it("drops a task that names itself as its parent", () => {
    const { tasks } = decode([{ id: 1, parent: 1 }]);
    expect(tasks[0]).not.toHaveProperty("parent");
    expect(tasks[0]).not.toHaveProperty("summary");
  });

  it("skips a deleted row that has no live variable data", () => {
    const { tasks, diagnostics } = decode([
      { id: 1, flags: DELETED, owned: false },
      { id: 2, flags: DELETED },
      { id: 3 },
    ]);
    expect(ids(tasks)).toEqual([2, 3]);
    expect(withCode(diagnostics, "record_skipped")).toEqual([
      {
        severity: "error",
        code: "record_skipped",
        stream: `${STORAGE}/FixedData`,
        offset: ADMINISTRATIVE_ROWS * RECORD_WIDTH,
        entity: { task: 1 },
        occurrences: 1,
        message: "task is marked deleted and has no live variable data",
      },
    ]);
  });

  it("skips a record outside FixedData", () => {
    const { tasks, diagnostics } = decode([{ id: 1 }, { id: 2, offset: 1_000_000 }]);
    expect(ids(tasks)).toEqual([1]);
    expect(withCode(diagnostics, "record_skipped").map((item) => item.message)).toEqual([
      "primary record offset is outside FixedData",
    ]);
  });

  it("resolves a duplicate identity by the preferred flag, then by the later row", () => {
    const preferredFirst = decode([
      { id: 5, displayId: 10, flags: PREFERRED },
      { id: 5, displayId: 20 },
    ]);
    expect(preferredFirst.tasks.map((task) => task.display_id)).toEqual([10]);
    const preferredLast = decode([
      { id: 5, displayId: 10 },
      { id: 5, displayId: 20, flags: PREFERRED },
    ]);
    expect(preferredLast.tasks.map((task) => task.display_id)).toEqual([20]);
    const neither = decode([
      { id: 5, displayId: 10 },
      { id: 5, displayId: 20 },
    ]);
    expect(neither.tasks.map((task) => task.display_id)).toEqual([20]);
    for (const { diagnostics } of [preferredFirst, preferredLast, neither]) {
      expect(withCode(diagnostics, "duplicate_key")).toMatchObject([
        { severity: "warning", entity: { task: 5 }, occurrences: 1 },
      ]);
    }
  });

  it("orders tasks by the secondary record's display key", () => {
    const { tasks } = decode(
      [
        { id: 1, order: 30 },
        { id: 2, order: 10 },
        { id: 3, order: 20 },
      ],
      { secondary: true },
    );
    expect(ids(tasks)).toEqual([2, 3, 1]);
  });

  it("reads scheduling and active state from the bits of its producer generation", () => {
    const rows = [
      { id: 1, secondaryFlags: 0x08 | 0x04 },
      { id: 2, secondaryFlags: 0x80 | 0x40 },
      { id: 3, secondaryFlags: 0 },
    ];
    const state = (version: number) =>
      decode(rows, { secondary: true, version }).tasks.map((task) => [task.scheduling, task.active]);
    expect(state(14)).toEqual([
      ["manual", true],
      ["auto", false],
      ["auto", false],
    ]);
    expect(state(16)).toEqual([
      ["auto", false],
      ["manual", true],
      ["auto", false],
    ]);
  });
});
