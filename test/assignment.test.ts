// The assignment row rules and the table's tolerance of damage, on synthetic
// streams: the fixtures do not contain stale rows or unreadable streams.

import { describe, expect, it } from "vitest";
import { readAssignments } from "../src/mpp/assignment.js";
import { ASSIGNMENT, FieldMap } from "../src/mpp/fieldmap.js";
import { NON_FINITE } from "../src/mpp/fields.js";
import { Props } from "../src/mpp/props.js";
import type { Assignment, Diagnostic, DiagnosticCode } from "../src/types.js";
import {
  Diagnostics,
  f64le,
  fixedMeta,
  MemoryContainer,
  put,
  u16le,
  u32le,
  variableStreams,
  zeros,
} from "./helpers.js";

const STORAGE = "   114/TBkndAssn";
const PRIMARY_META_ROW_WIDTH = 34;
const SECONDARY_META_ROW_WIDTH = 53;
const PRIMARY_RECORD_WIDTH = 110;
const SECONDARY_RECORD_WIDTH = 48;
const NULL_RESOURCE = -65_535;
/** The fallback VarMeta key of assignment notes. */
const NOTES_KEY = 71;
const STREAMS = ["FixedMeta", "FixedData", "VarMeta", "Var2Data", "Fixed2Meta", "Fixed2Data"];

interface Row {
  flags: number;
  id: number;
  task: number;
  resource: number;
  /** Whether the row owns a VarMeta entry. */
  owned: boolean;
  /** The physical record slot in `FixedData` and `Fixed2Data`. */
  slot: number;
}

const row = (id: number, task: number, resource: number): Row => ({
  flags: 0,
  id,
  task,
  resource,
  owned: true,
  slot: 0,
});

const withSlots = (rows: Row[]): Row[] => rows.map((item, slot) => ({ ...item, slot }));

const path = (name: string): string => `${STORAGE}/${name}`;

/**
 * Builds the assignment streams with rows stored in the given slots. A
 * secondary record carries a GUID whose bytes all equal the unique ID.
 */
function container(rows: readonly Row[], secondary: boolean): MemoryContainer {
  const slots = Math.max(0, ...rows.map((item) => item.slot + 1));
  const primary = zeros(slots * PRIMARY_RECORD_WIDTH);
  const secondaryData = zeros(slots * SECONDARY_RECORD_WIDTH);
  for (const item of rows) {
    const at = item.slot * PRIMARY_RECORD_WIDTH;
    put(primary, at, u32le(item.id));
    put(primary, at + 4, u32le(item.task));
    put(primary, at + 8, u32le(item.resource));
    secondaryData.fill(item.id & 0xff, item.slot * SECONDARY_RECORD_WIDTH, item.slot * SECONDARY_RECORD_WIDTH + 16);
  }
  const variable = variableStreams(
    rows
      .filter((item) => item.owned)
      .map((item) => ({ owner: item.id, key: NOTES_KEY, payload: Uint8Array.of(item.id & 0xff) })),
  );
  const meta = (width: number, record: number): Uint8Array =>
    fixedMeta(
      rows.map((item) => ({ flags: item.flags, offset: item.slot * record })),
      width,
    );
  const streams = new Map([
    [path("FixedMeta"), meta(PRIMARY_META_ROW_WIDTH, PRIMARY_RECORD_WIDTH)],
    [path("FixedData"), primary],
    [path("VarMeta"), variable.meta],
    [path("Var2Data"), variable.data],
  ]);
  if (secondary) {
    streams.set(path("Fixed2Meta"), meta(SECONDARY_META_ROW_WIDTH, SECONDARY_RECORD_WIDTH));
    streams.set(path("Fixed2Data"), secondaryData);
  }
  return new MemoryContainer(streams);
}

/** Decodes the streams against tasks and resources 1–3. */
function run(streams: MemoryContainer): { assignments: Assignment[]; diagnostics: Diagnostic[] } {
  const entities = [1, 2, 3].map((id) => ({ id }));
  const diagnostics = new Diagnostics();
  const assignments = readAssignments(
    streams,
    Props.empty(),
    entities,
    entities,
    0,
    { preserveUnknownFields: true, includeCustomFlags: true },
    diagnostics,
  );
  return { assignments, diagnostics: diagnostics.finish() };
}

/** Decodes the rows and returns the `record_skipped` diagnostics. */
function decode(rows: readonly Row[], secondary: boolean) {
  const { assignments, diagnostics } = run(container(rows, secondary));
  return { assignments, skips: diagnostics.filter((item) => item.code === "record_skipped") };
}

const ids = (assignments: readonly Assignment[]): number[] => assignments.map((item) => item.id);

const sample = (): MemoryContainer =>
  container(withSlots([row(1, 1, 1), row(2, 2, 2)]), true);

const reported = (diagnostics: readonly Diagnostic[], code: DiagnosticCode, stream: string) =>
  diagnostics.filter((item) => item.code === code && item.stream === path(stream));

describe("row rules", () => {
  it("skips rows without a live flag or variable data silently", () => {
    const rows = withSlots([row(1, 1, 1), row(2, 1, 2), row(3, 2, 1)]);
    rows[1]!.flags = 0x01;
    rows[2]!.owned = false;
    const { assignments, skips } = decode(rows, true);
    expect(ids(assignments)).toEqual([1]);
    expect(skips).toEqual([]);
    expect(assignments[0]).toMatchObject({ task: 1, resource: 1 });
    expect(assignments[0]!.notes).toEqual({ raw: Uint8Array.of(1) });
  });

  it("skips the null resource and repeated unique IDs silently", () => {
    const rows = withSlots([
      row(1, 1, 1),
      row(2, 2, NULL_RESOURCE),
      // Stale rows: a repeat of row 1, and a null-resource row repeating it.
      row(1, 1, 1),
      row(1, 3, NULL_RESOURCE),
    ]);
    const { assignments, skips } = decode(rows, true);
    expect(ids(assignments)).toEqual([1]);
    expect(skips).toEqual([]);
  });

  it("skips unresolvable and duplicate pairs with a warning", () => {
    const rows = withSlots([
      row(1, 1, 1),
      row(2, 9, 1),
      row(3, 1, 9),
      row(4, 1, 1),
      row(5, 2, 1),
    ]);
    const { assignments, skips } = decode(rows, true);
    expect(ids(assignments)).toEqual([1, 5]);
    expect(skips.map((item) => [item.severity, item.entity])).toEqual(
      [2, 3, 4].map((id) => ["warning", { assignment: id }]),
    );
    expect(skips[0]!.message).toContain("task");
    expect(skips[1]!.message).toContain("resource");
    expect(skips[2]!.message).toContain("earlier assignment");
  });

  it("resolves a repeated unique ID before the pair rule", () => {
    // A stale row with the same unique ID and pair is not a second
    // assignment of that pair.
    const rows = withSlots([row(1, 1, 1), row(2, 9, 1), row(2, 9, 1), row(1, 1, 1)]);
    const { assignments, skips } = decode(rows, true);
    expect(ids(assignments)).toEqual([1]);
    expect(skips).toHaveLength(1);
  });

  it("pairs out-of-order rows with their own secondary record", () => {
    const rows = [row(3, 3, 3), row(1, 1, 1), row(2, 2, 2)];
    [2, 0, 1].forEach((slot, index) => (rows[index]!.slot = slot));
    const { assignments, skips } = decode(rows, true);
    expect(skips).toEqual([]);
    // Metadata row order, not physical record order.
    expect(ids(assignments)).toEqual([3, 1, 2]);
    for (const assignment of assignments) {
      const byte = assignment.id.toString(16).padStart(2, "0");
      expect(assignment.task).toBe(assignment.id);
      expect(assignment.guid).toBe(
        `${byte.repeat(4)}-${byte.repeat(2)}-${byte.repeat(2)}-${byte.repeat(2)}-${byte.repeat(6)}`,
      );
    }
  });

  it("keeps every assignment, without a GUID, when the secondary streams are absent", () => {
    const { assignments, skips } = decode(withSlots([row(1, 1, 1), row(2, 2, 2)]), false);
    expect(ids(assignments)).toEqual([1, 2]);
    expect(skips).toEqual([]);
    expect(assignments.every((item) => item.guid === undefined)).toBe(true);
  });
});

describe("damage", () => {
  it.each(STREAMS)("turns an unreadable %s into a diagnostic, not a failed read", (name) => {
    const streams = sample();
    streams.failing = path(name);
    const { assignments, diagnostics } = run(streams);
    const found = reported(diagnostics, "record_truncated", name).filter((item) =>
      item.message.includes("broken sector chain"),
    );
    expect(found).toHaveLength(1);
    const secondary = name.startsWith("Fixed2");
    expect(found[0]!.severity).toBe(secondary ? "warning" : "error");
    if (secondary) {
      // Only the GUIDs are lost.
      expect(ids(assignments)).toEqual([1, 2]);
      expect(assignments.every((item) => item.guid === undefined)).toBe(true);
    } else if (name === "Var2Data") {
      // Rows are still live; their payloads are not readable.
      expect(ids(assignments)).toEqual([1, 2]);
    } else {
      expect(assignments).toEqual([]);
    }
  });

  it("says so when absent variable metadata proves no assignment live", () => {
    const streams = sample();
    streams.streams.delete(path("VarMeta"));
    const { assignments, diagnostics } = run(streams);
    expect(assignments).toEqual([]);
    const found = reported(diagnostics, "record_skipped", "VarMeta");
    expect(found).toHaveLength(1);
    expect(found[0]!.message).toContain("2 metadata rows");
  });

  it.each([
    ["FixedMeta", "error", []],
    ["VarMeta", "error", []],
    ["Fixed2Meta", "warning", [1, 2]],
  ] as const)("reports unparseable %s", (name, severity, decoded) => {
    const streams = sample();
    // A bad magic for the fixed metadata, a short header for VarMeta.
    let bytes = streams.streams.get(path(name))!;
    bytes.fill(0xff, 0, 8);
    if (name === "VarMeta") bytes = bytes.slice(0, 20);
    streams.streams.set(path(name), bytes);
    const { assignments, diagnostics } = run(streams);
    const found = reported(diagnostics, "record_truncated", name);
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe(severity);
    expect(ids(assignments)).toEqual(decoded);
  });

  it("skips a record outside FixedData with an error", () => {
    const streams = sample();
    streams.streams.set(
      path("FixedData"),
      streams.streams.get(path("FixedData"))!.slice(0, PRIMARY_RECORD_WIDTH),
    );
    const { assignments, diagnostics } = run(streams);
    expect(ids(assignments)).toEqual([1]);
    const found = reported(diagnostics, "record_skipped", "FixedData");
    expect(found).toHaveLength(1);
    expect(found[0]!.severity).toBe("error");
  });

  it("does not pair secondary metadata of another width", () => {
    // One stray byte, and a row count that differs from FixedMeta: either
    // would shift every row's secondary offset.
    for (const damage of [0, 1]) {
      const streams = sample();
      const meta = streams.streams.get(path("Fixed2Meta"))!;
      streams.streams.set(
        path("Fixed2Meta"),
        damage === 0
          ? put(zeros(meta.length + 1), 0, meta)
          : meta.slice(0, meta.length - SECONDARY_META_ROW_WIDTH),
      );
      const { assignments, diagnostics } = run(streams);
      expect(ids(assignments)).toEqual([1, 2]);
      expect(assignments.every((item) => item.guid === undefined)).toBe(true);
      expect(reported(diagnostics, "unverified_layout", "Fixed2Meta")).toHaveLength(1);
    }
    const { assignments, diagnostics } = run(sample());
    expect(assignments.every((item) => item.guid !== undefined)).toBe(true);
    expect(reported(diagnostics, "unverified_layout", "Fixed2Meta")).toEqual([]);
  });

  // A regression guard for the defensive branches: every stream is cut and
  // overwritten, and decoding must return rather than throw.
  it.each(STREAMS)("never throws on a truncated or overwritten %s", (name) => {
    const length = sample().streams.get(path(name))!.length;
    const cuts = [0, 1, 4, 8, 12, 15, 16, 17, 23, 24, 25, length >> 1, Math.max(length - 1, 0)];
    for (const cut of cuts.filter((value) => value <= length)) {
      const streams = sample();
      streams.streams.set(path(name), streams.streams.get(path(name))!.slice(0, cut));
      run(streams);
    }
    for (const fill of [0x00, 0xff, 0x7f, 0x80]) {
      const whole = sample();
      whole.streams.get(path(name))!.fill(fill);
      run(whole);
      // The header kept, every row and record overwritten.
      const body = sample();
      body.streams.get(path(name))!.fill(fill, 16);
      run(body);
    }
    const absent = sample();
    absent.streams.delete(path(name));
    run(absent);
  });
});

describe("values", () => {
  const map = FieldMap.forEntity(Props.empty(), ASSIGNMENT);
  const field = (name: string) => map.get(name)!;
  const reportedFor = (diagnostics: readonly Diagnostic[], name: string) =>
    diagnostics.filter((item) => item.code === "unknown_value" && item.field === field(name).key);

  it("drops and reports every non-finite typed number", () => {
    const numbers = {
      ASSIGNMENT_UNITS: "units",
      WORK: "work",
      ACTUAL_WORK: "actual_work",
      REMAINING_WORK: "remaining_work",
      COST: "cost",
      ACTUAL_COST: "actual_cost",
      REMAINING_COST: "remaining_cost",
    } as const;
    for (const [name, damaged] of Object.entries(numbers)) {
      const streams = container([row(1, 1, 1)], true);
      put(streams.streams.get(path("FixedData"))!, field(name).at, f64le(NaN));
      const { assignments, diagnostics } = run(streams);
      // Only the damaged number is dropped.
      for (const key of Object.values(numbers)) {
        expect(key in assignments[0]!, `${name}: ${key}`).toBe(key !== damaged);
      }
      expect(diagnostics.filter((item) => item.message === NON_FINITE)).toEqual(reportedFor(diagnostics, name));
      expect(reportedFor(diagnostics, name)).toMatchObject([{ occurrences: 1, entity: { assignment: 1 } }]);
    }
    const streams = container([row(1, 1, 1)], true);
    const variable = variableStreams([
      { owner: 1, key: field("OVERTIME_WORK").at, payload: f64le(Infinity) },
    ]);
    streams.streams.set(path("VarMeta"), variable.meta);
    streams.streams.set(path("Var2Data"), variable.data);
    const { assignments, diagnostics } = run(streams);
    expect(assignments[0]).not.toHaveProperty("overtime_work");
    expect(reportedFor(diagnostics, "OVERTIME_WORK")).toHaveLength(1);
  });

  it("names the runtime key of an unaddressed payload", () => {
    const streams = container([row(1, 1, 1)], true);
    const variable = variableStreams([
      { owner: 1, key: 16_414, payload: zeros(8) },
      { owner: 1, key: 60_000, payload: zeros(8) },
    ]);
    streams.streams.set(path("VarMeta"), variable.meta);
    streams.streams.set(path("Var2Data"), variable.data);
    const messages = run(streams)
      .diagnostics.filter((item) => item.code === "opaque_content")
      .map((item) => item.message);
    expect(messages).toHaveLength(2);
    expect(messages[0]).toContain("key 16414 (runtime key of Cost1)");
    expect(messages[1]).toContain("key 60000 has no");
  });

  /** Decodes one assignment with a short stored in a primary-record field. */
  function withShort(name: string, code: number) {
    const streams = container([row(1, 1, 1)], true);
    put(streams.streams.get(path("FixedData"))!, field(name).at, u16le(code));
    const { assignments, diagnostics } = run(streams);
    return { assignment: assignments[0]!, reported: reportedFor(diagnostics, name).length };
  }

  it("retains and reports an unknown rate table", () => {
    const known = withShort("COST_RATE_TABLE", 4);
    expect([known.assignment.rate_table, known.reported]).toEqual(["e", 0]);
    const unknown = withShort("COST_RATE_TABLE", 5);
    expect([unknown.assignment.rate_table, unknown.reported]).toEqual([{ unknown: 5 }, 1]);
    expect(unknown.assignment.extended).not.toHaveProperty([field("COST_RATE_TABLE").key]);
  });

  it("keeps a rate scale that is no time unit in extended", () => {
    const key = field("VARIABLE_RATE_UNITS").key;
    for (const [code, scale] of [[0, undefined], [3, "days"]] as const) {
      const { assignment, reported } = withShort("VARIABLE_RATE_UNITS", code);
      expect([assignment.rate_scale, assignment.extended[key], reported]).toEqual([scale, undefined, 0]);
    }
    for (const code of [-1, 6, 8]) {
      const { assignment, reported } = withShort("VARIABLE_RATE_UNITS", code);
      expect(assignment).not.toHaveProperty("rate_scale");
      expect([assignment.extended[key], reported]).toEqual([{ type: "integer", raw: code }, 1]);
    }
  });
});
