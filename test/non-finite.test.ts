// Non-finite numbers and damaged rate tables through the production task and
// resource readers, on synthetic one-record streams. Ported from Rust
// `fields/tests.rs`, `rate_table.rs` and `resource.rs`.

import { describe, expect, it } from "vitest";
import { FieldMap, RESOURCE, TASK, type Entity, type Field } from "../src/mpp/fieldmap.js";
import { NON_FINITE } from "../src/mpp/fields.js";
import { Props } from "../src/mpp/props.js";
import { rates } from "../src/mpp/rate-table.js";
import { readResources } from "../src/mpp/resource.js";
import { readTasks } from "../src/mpp/task.js";
import type { Diagnostic, Resource, Task } from "../src/types.js";
import {
  concat,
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

const ID = 42;
const OPTIONS = { preserveUnknownFields: true, includeCustomFlags: true };
const PRODUCER = { application: "Microsoft.Project 14.0", version: 14 };
const NUMERIC = ["NUMERIC", "WORK", "CURRENCY", "UNITS", "RATE"];

type Payload = { key: number; payload: Uint8Array };

function singleRecord(
  storage: string,
  meta: Uint8Array,
  record: Uint8Array,
  payloads: readonly Payload[],
): MemoryContainer {
  const variable = variableStreams(payloads.map((item) => ({ owner: ID, ...item })));
  return new MemoryContainer(
    new Map([
      [`${storage}/FixedMeta`, meta],
      [`${storage}/FixedData`, record],
      [`${storage}/VarMeta`, variable.meta],
      [`${storage}/Var2Data`, variable.data],
    ]),
  );
}

interface Outcome<T> {
  item: T;
  diagnostics: Diagnostic[];
}

function decodeTask(record: Uint8Array, payloads: readonly Payload[]): Outcome<Task> {
  // Three administrative rows precede the first task.
  const rows = Array.from({ length: 4 }, () => ({ offset: 0 }));
  const streams = singleRecord(TASK.storage, fixedMeta(rows, 47), record, payloads);
  streams.streams.set(`${TASK.storage}/Fixed2Meta`, fixedMeta(rows, 92));
  streams.streams.set(
    `${TASK.storage}/Fixed2Data`,
    zeros(FieldMap.forEntity(Props.empty(), TASK).maximum(1)),
  );
  const diagnostics = new Diagnostics();
  const tasks = readTasks(streams, Props.empty(), PRODUCER, 0, OPTIONS, diagnostics);
  expect(tasks).toHaveLength(1);
  return { item: tasks[0]!, diagnostics: diagnostics.finish() };
}

function decodeResource(
  record: Uint8Array,
  payloads: readonly Payload[],
  work = false,
): Outcome<Resource> {
  const meta = fixedMeta([{ offset: 0 }], 37);
  if (work) meta[16 + 9] = 0x02;
  const streams = singleRecord(RESOURCE.storage, meta, record, payloads);
  const diagnostics = new Diagnostics();
  const resources = readResources(streams, Props.empty(), [], PRODUCER, 0, OPTIONS, diagnostics);
  expect(resources).toHaveLength(1);
  return { item: resources[0]!, diagnostics: diagnostics.finish() };
}

function blankRecord(map: FieldMap): Uint8Array {
  return put(zeros(map.maximum(0)), map.get("UNIQUE_ID")!.at, u32le(ID));
}

/**
 * Stores a finite, a NaN and an infinite value in every numeric field in turn.
 * The finite one must be read, the others dropped with one warning.
 */
function sweep<T extends Task | Resource>(
  entity: Entity,
  base: Uint8Array,
  typed: Readonly<Record<string, keyof T>>,
  read: (record: Uint8Array, payloads: readonly Payload[]) => Outcome<T>,
): void {
  const types = new Set<string>();
  let variable = 0;
  const number = (item: T, field: Field): number | undefined => {
    const key = typed[field.name];
    const value = key === undefined ? item.extended[field.key] : item[key];
    return (value as { raw: number } | undefined)?.raw;
  };
  for (const field of FieldMap.forEntity(Props.empty(), entity).fields) {
    if (!NUMERIC.includes(field.dataType)) continue;
    types.add(field.dataType);
    if (field.block < 0) variable += 1;
    else expect(field.block, field.name).toBe(0);
    for (const stored of [1, NaN, Infinity]) {
      const bytes = f64le(stored);
      const { item, diagnostics } =
        field.block < 0
          ? read(base.slice(), [{ key: field.at, payload: bytes }])
          : read(put(base.slice(), field.at, bytes), []);
      const reported = diagnostics
        .filter((entry) => entry.message === NON_FINITE)
        .map((entry) => [entry.code, entry.field, entry.occurrences]);
      const finite = Number.isFinite(stored);
      expect(number(item, field), `${field.name} ${stored}`).toBe(finite ? stored : undefined);
      expect(reported, `${field.name} ${stored}`).toEqual(
        finite ? [] : [["unknown_value", field.key, 1]],
      );
    }
  }
  for (const type of ["NUMERIC", "WORK", "CURRENCY"]) expect(types).toContain(type);
  expect(variable).toBeGreaterThan(0);
}

describe("non-finite numbers", () => {
  it("a task drops and reports them", () => {
    const map = FieldMap.forEntity(Props.empty(), TASK);
    // With no name and no dates the record is a null placeholder, which is
    // decoded too.
    const blank = blankRecord(map);
    const created = map.get("CREATED")!;
    expect(created.block).toBe(0);
    const dated = put(blank.slice(), created.at, [0xc0, 0x12, 0x10, 0x27]);
    for (const record of [blank, dated]) {
      sweep<Task>(TASK, record, { WORK: "work", COST: "cost", FIXED_COST: "fixed_cost" }, decodeTask);
    }
  });

  it("a resource drops and reports them", () => {
    sweep<Resource>(
      RESOURCE,
      blankRecord(FieldMap.forEntity(Props.empty(), RESOURCE)),
      {
        MAX_UNITS: "max_units",
        PEAK: "peak_units",
        STANDARD_RATE: "standard_rate",
        OVERTIME_RATE: "overtime_rate",
        COST_PER_USE: "cost_per_use",
        WORK: "work",
        ACTUAL_WORK: "actual_work",
        REMAINING_WORK: "remaining_work",
        OVERTIME_WORK: "overtime_work",
        COST: "cost",
        ACTUAL_COST: "actual_cost",
        REMAINING_COST: "remaining_cost",
      },
      decodeResource,
    );
  });
});

/** 2027-01-05T23:59:00 in absolute tenths of a minute. */
const LATE = 226_252_790;
/** The last row's end in Project 16.0 (2149), and in Project 2010 and 2013 (2049). */
const LAST_ENDS = [873_100_791, 873_100_791 - 36_524 * 14_400] as const;

/**
 * A payload of `count` declared rows and the given stored ones: standard rate
 * per hour, flat overtime rate, cost per use, end.
 */
function payload(count: number, ...rows: [number, number, number, number][]): Uint8Array {
  return concat(
    put(zeros(16), 0, u16le(count)),
    ...rows.map(([standard, overtime, perUse, end]) => {
      const row = zeros(44);
      put(row, 0, f64le(standard));
      put(row, 8, u16le(2));
      put(row, 16, f64le(overtime));
      put(row, 24, u16le(8));
      put(row, 32, f64le(perUse));
      return put(row, 40, u32le(end));
    }),
  );
}

describe("rate tables", () => {
  it("ignores stale bytes after the declared rows", () => {
    const bytes = concat(payload(1, [50, 75, 1_500, LAST_ENDS[1]]), new Uint8Array(40).fill(0xab));
    expect(rates(bytes)).toEqual([
      {
        standard_rate: { raw: 50, unit: "hours" },
        overtime_rate: { raw: 75, unit: "flat" },
        cost_per_use: { raw: 1_500, amount: 15 },
      },
    ]);
  });

  it("starts a row at the previous stored end", () => {
    for (const last of LAST_ENDS) {
      const rows = rates(payload(2, [50, 0, 0, LATE], [60, 0, 0, last]))!;
      expect(rows.map((row) => row.from)).toEqual([undefined, "2027-01-05T23:59:00"]);
      expect(rows[1]!.standard_rate!.raw).toBe(60);
    }
  });

  it("gives no table for a count the payload does not back", () => {
    const row: [number, number, number, number] = [50, 0, 0, LAST_ENDS[0]];
    for (const count of [0, 2, 0xffff]) expect(rates(payload(count, row))).toBeUndefined();
    expect(rates(payload(1, row).subarray(0, 59))).toBeUndefined();
    expect(rates(Uint8Array.of(1))).toBeUndefined();
    expect(rates(zeros(0))).toBeUndefined();
  });

  const map = FieldMap.forEntity(Props.empty(), RESOURCE);
  const [a, b] = ["COST_RATE_A", "COST_RATE_B"].map((name) => map.get(name)!) as [Field, Field];
  const withTables = (first: Uint8Array, second: Uint8Array) =>
    decodeResource(
      blankRecord(map),
      [{ key: a.at, payload: first }, { key: b.at, payload: second }],
      true,
    );

  it("keeps a damaged table in extended with one warning", () => {
    for (const count of [0, 3]) {
      const damaged = payload(count, [80, 0, 0, 0]);
      const { item, diagnostics } = withTables(damaged, payload(1, [50, 0, 0, 0]));
      expect(item.rate_tables!.map((table) => table.id)).toEqual(["b"]);
      expect(item.extended[a.key]).toEqual({ type: "binary", raw: damaged });
      expect(item.extended).not.toHaveProperty([b.key]);
      expect(diagnostics.filter((entry) => entry.field === a.key)).toMatchObject([
        { severity: "warning", code: "count_mismatch", occurrences: 1 },
      ]);
    }
  });

  it("checks row rates like the standard rate", () => {
    // Every overtime rate here is flat, which a work resource has no use for.
    const { item, diagnostics } = withTables(payload(1, [NaN, 0, 0, 0]), payload(1, [50, 0, 0, 0]));
    // Only the damaged price is dropped, not its row or table.
    expect(item.rate_tables![0]!.rates).toEqual([
      { overtime_rate: { raw: 0, unit: "flat" }, cost_per_use: { raw: 0, amount: 0 } },
    ]);
    const messages = (key: string) =>
      diagnostics.filter((entry) => entry.field === key).map((entry) => entry.message);
    const flat = "work resource stores a flat rate unit";
    expect(messages(a.key)).toEqual([flat, NON_FINITE]);
    expect(messages(b.key)).toEqual([flat]);
  });
});
