// The building blocks: scalars, tables, property bags, field maps and the
// small rules of each entity reader.

import { describe, expect, it } from "vitest";
import { fromAbsoluteTenths, fromProjectDays, timeOfDay } from "../src/datetime.js";
import { Failure } from "../src/error.js";
import { producerVersion } from "../src/mpp/compobj.js";
import { decodeCodePage, documentSummary, summary } from "../src/mpp/document.js";
import { ASSIGNMENT, FieldMap, RESOURCE, TASK } from "../src/mpp/fieldmap.js";
import { FieldReader } from "../src/mpp/fields.js";
import {
  assignmentFields,
  PROPERTY_KEYS,
  propertyKey,
  resourceFields,
  taskFields,
  VARIABLE_SUBSTITUTIONS,
} from "../src/mpp/generated/index.js";
import { elementKey, isSharedKey, nativeKey, sharedSlot } from "../src/mpp/keys.js";
import { populateProject, Props, resolveProjectCalendar } from "../src/mpp/props.js";
import { Ancestry } from "../src/mpp/relation.js";
import { kind, uniqueId } from "../src/mpp/resource.js";
import * as scalars from "../src/mpp/scalars.js";
import { fixedRecord, FixedMeta, Truncated, VarMeta } from "../src/mpp/table.js";
import {
  applyOutlineState,
  chooseSecondaryMeta,
  effortDriven,
  extendedUnknownValue,
} from "../src/mpp/task.js";
import type { Diagnostic } from "../src/types.js";
import {
  concat,
  Diagnostics,
  f64le,
  MAGIC,
  propertyBag,
  put,
  u16le,
  u32le,
  utf16z,
  zeros,
} from "./helpers.js";

function ok<T>(result: T | Failure): T {
  if (result instanceof Failure) throw new Error(result.message);
  return result;
}

describe("dates and times", () => {
  it("crosses leap years from the project epoch", () => {
    expect(fromProjectDays(2, 0)).toBe("1984-01-02T00:00:00");
    expect(fromProjectDays(60, 10)).toBe("1984-02-29T00:01:00");
    expect(fromProjectDays(15_598, 4_800)).toBe("2026-09-14T08:00:00");
  });

  it("supports negative absolute tenths", () => {
    expect(fromAbsoluteTenths(-1)).toBe("1983-12-30T23:59:54");
    expect(fromAbsoluteTenths(0)).toBe("1983-12-31T00:00:00");
  });

  it("wraps a time of day at midnight", () => {
    expect(timeOfDay(4_800)).toBe("08:00:00");
    expect(timeOfDay(14_400)).toBe("00:00:00");
    expect(timeOfDay(14_410)).toBe("00:01:00");
  });
});

describe("scalars", () => {
  it("reads little-endian integers and reports a short buffer", () => {
    const bytes = Uint8Array.of(0xfe, 0xff, 0xff, 0xff, 0x7f);
    expect(scalars.u16(bytes)).toBe(0xfffe);
    expect(scalars.i16(bytes)).toBe(-2);
    expect(scalars.i32(bytes)).toBe(-2);
    expect(scalars.u32(bytes)).toBe(0xffff_fffe);
    expect(scalars.i16(bytes, 3)).toBe(0x7fff);
    expect(scalars.u16(bytes, 4)).toBeUndefined();
    expect(scalars.i32(bytes, 2)).toBeUndefined();
    expect(scalars.f64(bytes)).toBeUndefined();
  });

  it("keeps sentinels and units", () => {
    expect(scalars.date(u16le(0xffff))).toBeUndefined();
    expect(scalars.date(u16le(0))).toBe("1983-12-31T00:00:00");
    expect(scalars.date(u16le(1))).toBe("1984-01-01T00:00:00");
    expect(scalars.duration(-1, 7)).toBeUndefined();
    expect(scalars.durationValue(-1, 7).raw).toBe(-1);
    expect(scalars.duration(1, 0x28)).toEqual({
      raw: 1,
      unit: "elapsed_days",
      minutes: 0.1,
      estimated: true,
    });
    expect(scalars.durationValue(-4_800, 7)).toMatchObject({ unit: "days", minutes: -480 });
    expect(scalars.durationValue(10, 0x0e).unit).toEqual({ unknown: 14 });
    expect(scalars.generalUnit(13)).toBe("elapsed_years");
    expect(scalars.generalUnit(-1)).toBe("hours");
    expect(scalars.generalUnit(99)).toEqual({ unknown: 99 });
    // A rate-unit field reads 8 as a flat rate and has no elapsed units.
    expect(scalars.rateUnit(2)).toBe("hours");
    expect(scalars.rateUnit(-1)).toBe("hours");
    expect(scalars.rateUnit(8)).toBe("flat");
    expect(scalars.rateUnit(9)).toEqual({ unknown: 9 });
  });

  it("treats the reserved compact timestamps as absent", () => {
    const stamp = (tenths: number, days: number) =>
      scalars.compactTimestamp(concat(u16le(tenths), u16le(days)));
    expect(stamp(4_800, 15_598)).toBe("2026-09-14T08:00:00");
    expect(stamp(0xffff, 15_598)).toBe("2026-09-14T00:00:00");
    for (const days of [0, 1, 0xffff]) expect(stamp(0, days)).toBeUndefined();
    // A small day number with a time that is not a whole minute is not a date.
    expect(stamp(5, 50)).toBeUndefined();
    expect(stamp(10, 50)).toBe("1984-02-19T00:01:00");
    expect(scalars.compactTimestamp(zeros(3))).toBeUndefined();
  });

  it("derives values from finite numbers and drops the rest", () => {
    expect(scalars.work(f64le(2_400_000))).toEqual({ raw: 2_400_000, hours: 40 });
    expect(scalars.cost(f64le(125_000))).toEqual({ raw: 125_000, amount: 1_250 });
    expect(scalars.units(f64le(5_000))).toEqual({ raw: 5_000, percent: 50 });
    expect(scalars.rate(f64le(12.5), "hours")).toEqual({ raw: 12.5, unit: "hours" });
    const nan = Uint8Array.of(1, 0, 0, 0, 0, 0, 0xf8, 0x7f);
    expect(scalars.work(nan)).toBeUndefined();
    expect(scalars.cost(nan)).toBeUndefined();
    expect(scalars.units(nan)).toBeUndefined();
    expect(scalars.rate(f64le(-Infinity), "days")).toBeUndefined();
    expect(scalars.numberValue(f64le(Infinity))).toBeUndefined();
    // Damage is told from a missing value.
    expect(scalars.isNonFinite(nan)).toBe(true);
    expect(scalars.isNonFinite(f64le(1))).toBe(false);
    expect(scalars.isNonFinite(zeros(7))).toBe(false);
  });

  it("decodes UTF-16 up to the first NUL, replacing unpaired surrogates", () => {
    expect(scalars.utf16(utf16z("Zażółć"))).toBe("Zażółć");
    expect(scalars.utf16(concat(utf16z("ab"), utf16z("cd")))).toBe("ab");
    expect(scalars.utf16(concat(u16le(0xd83d), u16le(0xde00), u16le(0x41), zeros(1)))).toBe("😀A");
    expect(scalars.utf16(concat(u16le(0xd800), u16le(0x41)))).toBe("�A");
    expect(scalars.utf16(concat(u16le(0xfeff), u16le(0x41)))).toBe("﻿A");
    expect(scalars.utf16(zeros(0))).toBe("");
  });

  it("formats a GUID and treats the nil GUID as absent", () => {
    const bytes = Uint8Array.from({ length: 16 }, (_, index) => index + 1);
    expect(scalars.guid(bytes)).toBe("04030201-0605-0807-090a-0b0c0d0e0f10");
    expect(scalars.guid(zeros(16))).toBeUndefined();
    expect(scalars.guid(zeros(15))).toBeUndefined();
  });
});

describe("tables", () => {
  it("uses the physical row count of fixed metadata", () => {
    const bytes = put(put(zeros(16 + 20), 0, u32le(MAGIC)), 8, u32le(99));
    const meta = ok(FixedMeta.parse(bytes, 10));
    expect(meta.declaredCount).toBe(99);
    expect(meta.rowCount).toBe(2);
    expect(meta.row(2)).toBeUndefined();
    expect(FixedMeta.parse(zeros(36), 10)).toEqual(new Failure("fixed metadata magic is invalid"));
    expect(FixedMeta.parse(zeros(15), 10)).toEqual(
      new Failure("fixed metadata header is truncated"),
    );
  });

  it("cuts a fixed record at the next row, the maximum, and the stream end", () => {
    const bytes = put(zeros(16 + 30), 0, u32le(MAGIC));
    [0, 10, 40].forEach((offset, row) => put(bytes, 16 + row * 10 + 4, u32le(offset)));
    const meta = ok(FixedMeta.parse(bytes, 10));
    const data = zeros(44);
    expect(fixedRecord(data, meta, 0, 64)).toHaveLength(10);
    expect(fixedRecord(data, meta, 1, 20)).toHaveLength(20);
    expect(fixedRecord(data, meta, 2, 64)).toHaveLength(4);
    expect(fixedRecord(zeros(39), meta, 2, 64)).toBeUndefined();
    expect(fixedRecord(data, meta, 3, 64)).toBeUndefined();
  });

  it("keeps the last duplicate of a variable entry", () => {
    const bytes = put(zeros(24 + 24), 8, u32le(2));
    [4, 12].forEach((offset, index) => {
      const at = 24 + index * 12;
      put(bytes, at, u32le(7));
      put(bytes, at + 4, u32le(offset));
      put(bytes, at + 8, u16le(3));
    });
    const meta = ok(VarMeta.parse(bytes));
    const data = put(put(zeros(20), 12, u32le(1)), 16, [42]);
    expect(meta.payload(data, 7, 3)).toEqual(Uint8Array.of(42));
    expect(meta.keys(7)).toEqual([3]);
    expect(meta.containsOwner(7)).toBe(true);
    expect(meta.containsOwner(8)).toBe(false);
  });

  it("does not let a declared variable count drive the read", () => {
    const meta = ok(VarMeta.parse(put(zeros(24), 8, u32le(0xffff_ffff))));
    expect(meta.keys(0)).toEqual([]);
    expect(meta.declaredCount).toBe(0xffff_ffff);
    expect(VarMeta.parse(put(zeros(24), 0, u32le(5)))).toEqual(
      new Failure("variable metadata magic is invalid"),
    );
  });

  it("distinguishes an addressed truncated payload from absence", () => {
    const bytes = put(zeros(36), 8, u32le(1));
    put(bytes, 24, u32le(7));
    put(bytes, 28, u32le(4));
    put(bytes, 32, u16le(3));
    const meta = ok(VarMeta.parse(bytes));
    expect(meta.payloadState(zeros(6), 7, 3)).toEqual(new Truncated(4));
    expect(meta.payloadState(zeros(6), 7, 4)).toBeUndefined();
    expect(meta.payload(zeros(6), 7, 3)).toBeUndefined();
  });
});

describe("diagnostics", () => {
  it("aggregates repeats and keeps separate causes apart", () => {
    const diagnostics = new Diagnostics();
    const skipped = (message: string, offset?: number): void =>
      diagnostics.push({
        severity: "error",
        code: "record_skipped",
        stream: "tasks/FixedData",
        offset,
        message,
      });
    skipped("record is undersized", 10);
    skipped("record is deleted");
    skipped("record is undersized", 20);
    diagnostics.simple("error", "record_skipped", undefined, "record is undersized");
    expect(diagnostics.finish()).toEqual([
      {
        severity: "error",
        code: "record_skipped",
        stream: "tasks/FixedData",
        offset: 10,
        occurrences: 2,
        message: "record is undersized",
      },
      {
        severity: "error",
        code: "record_skipped",
        stream: "tasks/FixedData",
        occurrences: 1,
        message: "record is deleted",
      },
      { severity: "error", code: "record_skipped", occurrences: 1, message: "record is undersized" },
    ]);
  });
});

describe("identity and keys", () => {
  it("accepts the documented producer separators", () => {
    expect(producerVersion("Microsoft.Project 14.0")).toBe(14);
    expect(producerVersion("Microsoft.Project.16.0")).toBe(16);
    expect(producerVersion("Microsoft.Project 14")).toBeUndefined();
    expect(producerVersion("Microsoft.Project x.0")).toBeUndefined();
  });

  it("names shared slots in snake case and native fields by identifier", () => {
    expect(sharedSlot("OUTLINE_CODE3")).toEqual({ key: "outline_code3", flag: false, kind: "outline_code" });
    expect(sharedSlot("FLAG12")).toEqual({ key: "flag12", flag: true, kind: "flag" });
    expect(sharedSlot("TEXT30")?.key).toBe("text30");
    for (const name of ["TEXT0", "DURATION1_UNITS", "START", "COST_VARIANCE", "FLAGS"]) {
      expect(sharedSlot(name)).toBeUndefined();
    }
    expect(nativeKey(0x0b40_00a4)).toBe("mpp14:0x0B4000A4");
  });

  it("counts only shared slots as custom keys, as Rust's FieldKey::Shared", () => {
    expect(isSharedKey("text3")).toBe(true);
    expect(isSharedKey("outline_code1")).toBe(true);
    expect(isSharedKey("mpp14:0x0B4000A4")).toBe(false);
    expect(isSharedKey("mspdi:0x0B400033")).toBe(false);
    expect(isSharedKey("mspdi:FreeSlack")).toBe(false);
  });

  it("gives native and element keys their format prefix", () => {
    expect(nativeKey(0x0b40_00a4, "mpp14")).toBe("mpp14:0x0B4000A4");
    expect(nativeKey(0x0b40_0033, "mspdi")).toBe("mspdi:0x0B400033");
    expect(elementKey("mspdi", "FreeSlack")).toBe("mspdi:FreeSlack");
    expect(JSON.stringify(elementKey("mspdi", "FreeSlack"))).toBe('"mspdi:FreeSlack"');
  });
});

describe("generated registry", () => {
  it("has the normative counts", () => {
    expect(Object.keys(PROPERTY_KEYS)).toHaveLength(94);
    expect(VARIABLE_SUBSTITUTIONS).toHaveLength(30);
    expect(
      taskFields().fields.length + resourceFields().fields.length + assignmentFields().fields.length,
    ).toBe(1324);
    expect(propertyKey("TASK_FIELD_MAP")).toBe(131_092);
    expect(VARIABLE_SUBSTITUTIONS).toContainEqual(["Assignment", "Cost1", 16_414]);
    expect(taskFields().fields[0]).toEqual({
      name: "UNIQUE_ID",
      dataType: "INTEGER",
      unitsField: undefined,
      id: 0x0b40_0056,
      block: 0,
      at: 0,
    });
  });
});

describe("project properties", () => {
  const short = (name: string, value: number) => [propertyKey(name), u16le(value)] as const;
  const calendarName = (name: string) =>
    [propertyKey("DEFAULT_CALENDAR_NAME"), utf16z(name)] as const;
  const base = (id: number, name: string, extra: object = {}) => ({ id, name, ...extra });

  function decode(
    entries: readonly (readonly [number, Uint8Array])[],
    calendars: readonly { id: number; name?: string; base?: number; resource?: number }[] = [],
    preserve = true,
  ) {
    const props = ok(Props.parse(propertyBag(entries)));
    const diagnostics = new Diagnostics();
    const properties = populateProject(props, preserve, diagnostics);
    resolveProjectCalendar(props, calendars, properties, diagnostics);
    return { properties, diagnostics: diagnostics.finish() };
  }

  it("parses entries with odd-length padding and stops at a damaged one", () => {
    const bag = concat(
      propertyBag([
        [5, Uint8Array.of(1, 2, 3)],
        [6, Uint8Array.of(4, 5)],
      ]),
      u32le(100),
      u32le(7),
      zeros(4),
    );
    const props = ok(Props.parse(bag));
    expect(props.keys()).toEqual([5, 6]);
    expect(props.get(5)).toEqual(Uint8Array.of(1, 2, 3));
    expect(props.offset(6)).toBe(16 + 12 + 4 + 12);
    expect(props.getI16(6)).toBe(0x0504);
    expect(props.getI32(6)).toBeUndefined();
    expect(Props.parse(zeros(8))).toEqual(new Failure("property bag header is truncated"));
  });

  it("removes a resolved calendar and week start from extended", () => {
    const { properties, diagnostics } = decode(
      [calendarName("Standard"), short("WEEK_START_DAY", 1)],
      [base(1, "Standard"), base(2, "Night Shift")],
    );
    expect(properties.calendar).toBe(1);
    expect(properties.week_start).toBe("monday");
    expect(properties.extended).toEqual({});
    expect(diagnostics).toEqual([]);
  });

  it("keeps unresolved values in extended with a warning", () => {
    const { properties, diagnostics } = decode(
      [calendarName("Missing"), short("WEEK_START_DAY", 9)],
      [base(1, "Standard")],
    );
    const calendarKey = nativeKey(propertyKey("DEFAULT_CALENDAR_NAME"));
    const weekKey = nativeKey(propertyKey("WEEK_START_DAY"));
    expect(properties.calendar).toBeUndefined();
    expect(properties.week_start).toBeUndefined();
    expect(Object.keys(properties.extended).sort()).toEqual([calendarKey, weekKey].sort());
    expect(diagnostics.map((item) => [item.code, item.field, item.entity])).toEqual([
      ["unknown_value", weekKey, "project"],
      ["unknown_value", calendarKey, "project"],
    ]);
    expect(diagnostics[1]!.message).toBe("project calendar name matches no base calendar");

    const several = decode([calendarName("Standard")], [base(1, "Standard"), base(2, "Standard")]);
    expect(several.properties.calendar).toBeUndefined();
    expect(several.diagnostics[0]!.message).toBe(
      "project calendar name matches several base calendars",
    );
  });

  it("never takes a resource or derived calendar as the project calendar", () => {
    const { properties } = decode(
      [calendarName("Standard")],
      [base(1, "Standard", { resource: 4 }), base(2, "Standard", { base: 3 })],
    );
    expect(properties.calendar).toBeUndefined();
  });

  it("gives scheduling properties their public semantics", () => {
    const forward = decode([
      short("SCHEDULE_FROM", 1),
      short("HONOR_CONSTRAINTS", 0),
      short("DEFAULT_TASK_TYPE", 2),
    ]).properties;
    expect(forward).toMatchObject({
      schedule_from: "start",
      honor_constraints: true,
      default_task_type: "fixed_work",
      extended: {},
    });
    const backward = decode([short("SCHEDULE_FROM", 0), short("HONOR_CONSTRAINTS", 1)]).properties;
    expect(backward).toMatchObject({ schedule_from: "finish", honor_constraints: false });
    expect(backward.default_task_type).toBeUndefined();
  });

  it("keeps unknown scheduling codes raw with a warning, outside extended", () => {
    const { properties, diagnostics } = decode([
      short("SCHEDULE_FROM", 7),
      short("DEFAULT_TASK_TYPE", -3),
    ]);
    expect(properties.schedule_from).toEqual({ unknown: 7 });
    expect(properties.default_task_type).toEqual({ unknown: -3 });
    expect(properties.extended).toEqual({});
    expect(diagnostics.map((item) => item.message)).toEqual([
      "schedule-from code retained as a raw value",
      "default task type code retained as a raw value",
    ]);
  });

  it("keeps unmodeled properties as binary, in numeric order, when asked to", () => {
    const entries = [
      [0x7000_0001, Uint8Array.of(9)],
      [propertyKey("CURRENCY_DIGITS"), u16le(2)],
    ] as const;
    const kept = decode(entries);
    expect(Object.keys(kept.properties.extended)).toEqual([
      nativeKey(propertyKey("CURRENCY_DIGITS")),
      "mpp14:0x70000001",
    ]);
    expect(kept.properties.extended["mpp14:0x70000001"]).toEqual({
      type: "binary",
      raw: Uint8Array.of(9),
    });
    // Only the key the registry does not describe is diagnosed.
    expect(kept.diagnostics).toEqual([
      {
        severity: "warning",
        code: "unknown_field",
        stream: "   114/Props",
        entity: "project",
        field: "mpp14:0x70000001",
        occurrences: 1,
        message: "unknown project property retained as binary content",
      },
    ]);
    const dropped = decode(entries, [], false);
    expect(dropped.properties.extended).toEqual({});
    expect(dropped.diagnostics).toEqual([]);
  });
});

describe("field maps", () => {
  const empty = Props.empty();

  /** A 28-byte descriptor: fixed offset (0xFFFF for variable), field id, category. */
  function descriptor(offset: number, id: number, category: number, size = 0): Uint8Array {
    const bytes = zeros(28);
    put(bytes, 4, u16le(offset));
    put(bytes, 12, u32le(id));
    put(bytes, 20, u16le(category));
    return put(bytes, 22, u16le(size));
  }

  const taskMap = (...descriptors: Uint8Array[]) =>
    FieldMap.forEntity(
      ok(Props.parse(propertyBag([[propertyKey("TASK_FIELD_MAP"), concat(...descriptors)]]))),
      TASK,
    );

  function report(map: FieldMap, preserve = true): Diagnostic[] {
    const diagnostics = new Diagnostics();
    map.report(TASK, preserve, diagnostics);
    return diagnostics.finish();
  }

  it("reports a malformed descriptor at its offset in the property stream", () => {
    const map = taskMap(descriptor(0, 0x0b40_0001, 0xffff));
    expect(map.malformed).toEqual([[28, 0x0b40_0001]]);
    // No usable descriptor is left, so the fallback map is active.
    expect(map.fallback).toBe(true);
    expect(report(map).map((item) => [item.severity, item.code, item.offset])).toEqual([
      ["warning", "fallback_field_map", undefined],
      ["error", "malformed_descriptor", 28],
    ]);
  });

  it("keeps each entity class in its own fallback map", () => {
    const tasks = FieldMap.forEntity(empty, TASK);
    const resources = FieldMap.forEntity(empty, RESOURCE);
    expect(tasks.fallback && resources.fallback).toBe(true);
    expect(tasks.get("PARENT_TASK_UNIQUE_ID")).toBeDefined();
    expect(resources.get("PARENT_TASK_UNIQUE_ID")).toBeUndefined();
    expect(resources.get("MATERIAL_LABEL")).toBeDefined();
  });

  it("keeps the fallback assignment map's own variable keys", () => {
    const map = FieldMap.forEntity(empty, ASSIGNMENT);
    expect(map.fallback).toBe(true);
    // Only a runtime map would move Cost1 to key 16414.
    expect(map.get("COST1")).toMatchObject({ block: -1, at: 119, key: "cost1" });
    expect(map.get("DELAY")).toMatchObject({ block: 0, at: 24 });
    expect(map.get("PARENT_TASK_UNIQUE_ID")).toBeUndefined();
  });

  it("builds a runtime map: blocks, variable keys, unknown and opaque descriptors", () => {
    const map = taskMap(
      descriptor(0, 0x0b40_0056, 0x02),
      descriptor(4, 0x0b40_0017, 0x02),
      descriptor(0xffff, 0x0b40_000e, 0x08),
      // An offset that drops starts the secondary block.
      descriptor(0, 0x0b40_7777, 0x02, 6),
      descriptor(0, 0x0c40_0001, 0x02),
      descriptor(0, 0x0b40_0002, 0x0b),
      descriptor(0, 0x0b40_0003, 0x0b),
    );
    expect(map.fallback).toBe(false);
    expect(map.fields.map((field) => [field.name, field.block, field.at, field.width])).toEqual([
      ["UNIQUE_ID", 0, 0, 4],
      ["ID", 0, 4, 4],
      ["NAME", -1, 0x000e, 1],
      ["UNKNOWN_0B407777", 1, 0, 6],
    ]);
    expect(map.get("UNKNOWN_0B407777")).toMatchObject({
      dataType: "BINARY",
      key: "mpp14:0x0B407777",
      native: true,
    });
    expect(map.maximum(0)).toBe(8);
    expect(map.maximum(1)).toBe(6);
    expect(map.unknown).toEqual([0x0b40_7777]);
    expect(map.opaqueMetadata).toEqual([[0x0b, 2]]);
    expect(report(map).map((item) => [item.code, item.occurrences])).toEqual([
      ["unknown_field", 1],
      ["opaque_content", 2],
    ]);
    expect(report(map, false)).toEqual([]);
  });

  /** A task reader over `primaryMeta` and an empty primary record. */
  const metaReader = (map: FieldMap, primaryMeta: Uint8Array): FieldReader =>
    new FieldReader(
      map,
      TASK,
      {
        primary: zeros(16),
        secondary: undefined,
        primaryMeta,
        secondaryMeta: undefined,
        primaryOffset: 0,
        secondaryOffset: undefined,
      },
      ok(VarMeta.parse(zeros(24))),
      zeros(0),
      1,
    );

  it("reads a metadata bit at the field's descriptor position", () => {
    const map = taskMap(
      descriptor(0, 0x0b40_0056, 0x02),
      // Another class still takes a position.
      descriptor(0, 0x0c40_0001, 0x02),
      descriptor(4, 0x0b40_0017, 0x02),
      descriptor(0, 0x0b40_00d3, 0x0b),
      descriptor(0, 0x0b40_00d3, 0x0b),
    );
    expect([map.position(0x0c40_0001), map.position(0x0b40_00d3), map.position(1)]).toEqual([
      1,
      3,
      undefined,
    ]);
    const meta = zeros(47);
    expect(metaReader(map, meta).metaBit(0x0b40_00d3, 33)).toBe(false);
    meta[8] = 0x08;
    expect(metaReader(map, meta).metaBit(0x0b40_00d3, 33)).toBe(true);
    // A mapped field ignores the fallback bit.
    meta[8] = 0;
    meta[12] = 0x02;
    expect(metaReader(map, meta).metaBit(0x0b40_00d3, 33)).toBe(false);
  });

  it("reads a metadata bit at the fallback position without a stored map", () => {
    const map = FieldMap.forEntity(empty, TASK);
    expect(map.position(0x0b40_00d3)).toBeUndefined();
    // Bit 33 is byte 8 + 4, bit 1; byte 5 stays zero.
    const meta = zeros(47);
    meta[12] = 0x02;
    expect(metaReader(map, meta).metaBit(0x0b40_00d3, 33)).toBe(true);
    meta[12] = 0xfd;
    meta[5] = 0xff;
    expect(metaReader(map, meta).metaBit(0x0b40_00d3, 33)).toBe(false);
    expect(metaReader(map, zeros(12)).metaBit(0x0b40_00d3, 33)).toBeUndefined();
  });

  it("decodes a primary record through the fallback offsets", () => {
    const map = FieldMap.forEntity(empty, ASSIGNMENT);
    const primary = zeros(110);
    put(primary, 0, u32le(7));
    put(primary, 4, u32le(3));
    put(primary, 8, u32le(2));
    // A compact timestamp: tenths of a minute (08:00), then a day number.
    put(primary, 12, u16le(4_800));
    put(primary, 14, u16le(10_000));
    put(primary, 46, f64le(5_000));
    put(primary, 54, f64le(2_400_000));
    const reader = new FieldReader(
      map,
      ASSIGNMENT,
      {
        primary,
        secondary: undefined,
        primaryMeta: zeros(34),
        secondaryMeta: undefined,
        primaryOffset: 0,
        secondaryOffset: undefined,
      },
      ok(VarMeta.parse(zeros(24))),
      zeros(0),
      7,
    );
    expect(reader.integer("UNIQUE_ID")).toBe(7);
    expect(reader.integer("TASK_UNIQUE_ID")).toBe(3);
    expect(reader.integer("RESOURCE_UNIQUE_ID")).toBe(2);
    expect(reader.date("START")).toMatch(/T08:00:00$/);
    expect(reader.units("ASSIGNMENT_UNITS")).toEqual({ raw: 5_000, percent: 50 });
    expect(reader.work("WORK")).toEqual({ raw: 2_400_000, hours: 40 });
    expect(reader.guid("GUID")).toBeUndefined();
    expect(reader.isReadable("WORK")).toBe(true);
    expect(reader.isReadable("GUID")).toBe(false);
  });
});

describe("tasks", () => {
  it("applies outline state to branches only", () => {
    const tasks = [
      { id: 1, parent: undefined, summary: undefined, open: true as const },
      { id: 2, parent: 1, summary: undefined, open: true as const },
      { id: 3, parent: 1, summary: undefined, open: undefined },
    ];
    applyOutlineState(tasks);
    expect(tasks).toEqual([
      { id: 1, parent: undefined, summary: true, open: true },
      { id: 2, parent: 1, summary: undefined, open: undefined },
      { id: 3, parent: 1, summary: undefined, open: undefined },
    ]);
  });

  it("moves the effort-driven bit between producer generations", () => {
    const meta = zeros(47);
    meta[11] = 0x10;
    expect(effortDriven(meta, 14)).toBe(true);
    expect(effortDriven(meta, 16)).toBe(false);
    meta[13] = 0x08;
    expect(effortDriven(meta, 16)).toBe(true);
    expect(effortDriven(zeros(11), 14)).toBeUndefined();
  });

  it("prefers an exact fit among secondary widths with equal row counts", () => {
    const stream = (length: number) => put(zeros(16 + length), 0, u32le(MAGIC));
    // 19 rows of 93 bytes also read as 19 rows of 92 with a remainder.
    expect(chooseSecondaryMeta(stream(19 * 93), 19)?.width).toBe(93);
    expect(chooseSecondaryMeta(stream(19 * 92), 19)?.width).toBe(92);
    // Without an exact fit the narrowest width wins.
    expect(chooseSecondaryMeta(stream(19 * 92 + 5), 19)?.width).toBe(92);
    expect(chooseSecondaryMeta(zeros(8), 19)).toBeUndefined();
  });

  it("validates extended enumerations and percentages", () => {
    const field = (dataType: string) => ({ dataType }) as Parameters<typeof extendedUnknownValue>[0];
    const integer = (raw: number) => ({ type: "integer", raw }) as const;
    const enumeration = "unknown enumeration value retained as a raw code";
    expect(extendedUnknownValue(field("PERCENTAGE"), integer(100))).toBeUndefined();
    expect(extendedUnknownValue(field("PERCENTAGE"), integer(101))).toBe(enumeration);
    expect(extendedUnknownValue(field("CONSTRAINT"), integer(9))).toBeUndefined();
    expect(extendedUnknownValue(field("CONSTRAINT"), integer(10))).toBe(enumeration);
    expect(extendedUnknownValue(field("ACCRUE"), integer(0))).toBe(enumeration);
    expect(extendedUnknownValue(field("TIME_UNITS"), integer(-1))).toBeUndefined();
    expect(extendedUnknownValue(field("TIME_UNITS"), integer(0x27))).toBeUndefined();
    expect(extendedUnknownValue(field("TIME_UNITS"), integer(14))).toBe(enumeration);
    expect(extendedUnknownValue(field("SHORT"), integer(-5))).toBeUndefined();
    expect(
      extendedUnknownValue(field("DURATION"), {
        type: "duration",
        ...scalars.durationValue(10, 14),
      }),
    ).toBe("unknown duration unit retained as a raw code");
  });
});

describe("resources", () => {
  it("moves the work test between producer generations", () => {
    const primary = zeros(37);
    primary[9] = 0x02;
    expect(kind(primary, undefined, 14)).toBe("work");
    // The 2010 bit means nothing to a 2013+ reader, and the reverse.
    expect(kind(primary, undefined, 15)).toBe("material");
    primary[12] = 0x10;
    expect(kind(primary, undefined, 15)).toBe("work");
  });

  it("reads the unique ID where the field map places it", () => {
    const record = concat(u32le(4), u32le(9));
    const resourceMap = (...ids: number[]) =>
      FieldMap.forEntity(
        ok(
          Props.parse(
            propertyBag([
              [
                propertyKey("RESOURCE_FIELD_MAP"),
                concat(
                  ...ids.map((id, index) =>
                    put(put(put(zeros(28), 4, u16le(index * 4)), 12, u32le(id)), 20, u16le(0x02)),
                  ),
                ),
              ],
            ]),
          ),
        ),
        RESOURCE,
      );
    // Project 2013+: the display ID first, then the unique ID.
    expect(uniqueId(resourceMap(0x0c40_0000, 0x0c40_001b), record)).toBe(9);
    // Project 2010 and the compiled map: the unique ID first.
    expect(uniqueId(resourceMap(0x0c40_001b, 0x0c40_0000), record)).toBe(4);
    expect(uniqueId(FieldMap.forEntity(Props.empty(), RESOURCE), record)).toBe(4);
    // A map that does not place it falls back to the leading int.
    expect(uniqueId(resourceMap(0x0c40_0000), record)).toBe(4);
  });

  it("is a cost resource only when the secondary bit is set", () => {
    const primary = zeros(37);
    const secondary = zeros(50);
    expect(kind(primary, secondary, 14)).toBe("material");
    secondary[8] = 0x10;
    expect(kind(primary, secondary, 14)).toBe("cost");
    // The same bit is read for both generations.
    expect(kind(primary, secondary, 15)).toBe("cost");
  });
});

describe("relations", () => {
  const task = (id: number, parent?: number) => ({ id, parent });

  it("rejects ancestor links in both directions", () => {
    const ancestry = new Ancestry([task(1), task(2, 1), task(3, 2), task(4)]);
    expect(ancestry.rejection(3, 1)).toBe("relation links a task to one of its own ancestors");
    expect(ancestry.rejection(1, 3)).toBeDefined();
    expect(ancestry.rejection(3, 4)).toBeUndefined();
    expect(ancestry.rejection(4, 9)).toBe("relation refers to a task the file does not contain");
    expect(ancestry.rejection(0, 4)).toBe("relation refers to task unique ID zero");
    expect(ancestry.rejection(4, 4)).toBe("relation links a task to itself");
  });

  it("terminates on a parent cycle", () => {
    const ancestry = new Ancestry([task(1, 2), task(2, 1)]);
    expect(ancestry.rejection(1, 2)).toBeDefined();
  });
});

describe("document metadata", () => {
  const VT_I2 = 2;
  const VT_LPSTR = 30;
  const VT_LPWSTR = 31;
  const ansi = (bytes: number[]) =>
    concat(u32le(VT_LPSTR), u32le(bytes.length + 1), bytes, zeros(1));
  const wide = (text: string) => concat(u32le(VT_LPWSTR), u32le(text.length + 1), utf16z(text));

  /** A one-section property set declaring code page 1252. */
  function propertySet(properties: readonly (readonly [number, Uint8Array])[]): Uint8Array {
    const entries = [[1, concat(u32le(VT_I2), u16le(1252), zeros(2))] as const, ...properties];
    let section = zeros(8 + entries.length * 8);
    put(section, 4, u32le(entries.length));
    for (const [index, [id, value]] of entries.entries()) {
      put(section, 8 + index * 8, u32le(id));
      put(section, 12 + index * 8, u32le(section.length));
      section = concat(section, value);
    }
    put(section, 0, u32le(section.length));
    const header = zeros(48);
    put(header, 0, u16le(0xfffe));
    put(header, 24, u32le(1));
    put(header, 44, u32le(48));
    return concat(header, section);
  }

  it("reads ANSI and Unicode document properties", () => {
    const set = propertySet([
      // "Résumé €" in Windows-1252.
      [2, ansi([0x52, 0xe9, 0x73, 0x75, 0x6d, 0xe9, 0x20, 0x80])],
      [3, wide("Plan")],
      [14, wide("Manager")],
    ]);
    expect(summary(set)).toEqual({ title: "Résumé €", subject: "Plan", author: undefined });
    expect(documentSummary(set)).toEqual({ manager: "Manager", company: undefined });
  });

  it("reports a property set it cannot use", () => {
    expect(summary(zeros(60))).toEqual(
      new Failure("property-set header is invalid or truncated"),
    );
    const cut = propertySet([[2, wide("Title")]]);
    put(cut, 48, u32le(4_000));
    expect(summary(cut)).toEqual(new Failure("property-set section exceeds its stream"));
    const long = propertySet([[2, concat(u32le(VT_LPWSTR), u32le(500), zeros(4))]]);
    expect(summary(long)).toEqual(new Failure("document property 2 exceeds its section"));
  });

  it("decodes legacy code pages", () => {
    expect(decodeCodePage(Uint8Array.of(0x5a, 0x61, 0xbf, 0xf3, 0xb3, 0xe6), 1250)).toBe("Zażółć");
    expect(decodeCodePage(utf16z("ab").subarray(0, 4), 1200)).toBe("ab");
    expect(decodeCodePage(Uint8Array.of(0xc3, 0xa9), 65001)).toBe("é");
    // An unlisted code page is read as UTF-8, with replacement characters.
    expect(decodeCodePage(Uint8Array.of(0x41, 0xff), 437)).toBe("A�");
    // A byte-order mark overrides the declared code page.
    expect(decodeCodePage(Uint8Array.of(0xef, 0xbb, 0xbf, 0xc3, 0xa9), 1252)).toBe("é");
  });
});
