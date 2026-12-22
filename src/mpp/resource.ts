// Resources (§9).
//
// Resources reuse the task reader's field-map machinery. What is specific to
// them is the row-liveness rule, the metadata-driven work/material/cost
// distinction, and the calendar association, which comes from the calendar
// table rather than from a mapped field.

import type { Diagnostics } from "../diagnostics.js";
import { Failure } from "../error.js";
import type { CostRateTable, Producer, Rate, Resource, ResourceKind } from "../types.js";
import type { Container } from "./cfb.js";
import { FieldMap, RESOURCE } from "./fieldmap.js";
import { FieldReader, NON_FINITE } from "./fields.js";
import type { Props } from "./props.js";
import { RATE_TABLE_FIELDS, rates } from "./rate-table.js";
import { accrual, EMPTY, i32 } from "./scalars.js";
import { compact, decodeMask, notes, optionalStream, type ReadOptions } from "./shared.js";
import { fixedRecord, FixedMeta, VarMeta } from "./table.js";

const STORAGE = "   114/TBkndRsc";
const PRIMARY_META_ROW_WIDTH = 37;
const MIN_IDENTITY_WIDTH = 8;
const MIN_SECONDARY_RECORD_WIDTH = 24;
const VERIFIED_SECONDARY_META_WIDTH = 50;

/**
 * Base properties are read into typed fields; everything else the field map
 * yields lands in `extended`.
 */
const BASE_FIELDS = new Set([
  "UNIQUE_ID",
  "ID",
  "NAME",
  "INITIALS",
  "GROUP",
  "CODE",
  "EMAIL_ADDRESS",
  "MATERIAL_LABEL",
  "GUID",
  "MAX_UNITS",
  "PEAK",
  "STANDARD_RATE",
  "OVERTIME_RATE",
  "COST_PER_USE",
  "COST_RATE_A",
  "COST_RATE_B",
  "COST_RATE_C",
  "COST_RATE_D",
  "COST_RATE_E",
  "ACCRUE_AT",
  "AVAILABLE_FROM",
  "AVAILABLE_TO",
  "WORK",
  "ACTUAL_WORK",
  "REMAINING_WORK",
  "OVERTIME_WORK",
  "COST",
  "ACTUAL_COST",
  "REMAINING_COST",
  "NOTES",
]);

/** What a resource needs to know about a calendar to find its own. */
interface CalendarOwner {
  id: number;
  resource: number | undefined;
}

export function readResources(
  container: Container,
  projectProps: Props,
  calendars: readonly CalendarOwner[],
  producer: Producer,
  xorMask: number,
  options: ReadOptions,
  diagnostics: Diagnostics,
): Resource[] {
  const stream = (name: string): string => `${STORAGE}/${name}`;
  // The storage is optional: a file with no resource table simply omits it.
  const metaBytes = optionalStream(container, stream("FixedMeta"));
  const fixedBytes = optionalStream(container, stream("FixedData"));
  if (!metaBytes || !fixedBytes) return [];
  const fixedData = decodeMask(fixedBytes, xorMask);
  const meta = FixedMeta.parse(metaBytes, PRIMARY_META_ROW_WIDTH);
  if (meta instanceof Failure) {
    diagnostics.simple(
      "error",
      "record_truncated",
      stream("FixedMeta"),
      `resource metadata could not be read: ${meta.message}`,
    );
    return [];
  }
  if (meta.declaredCount !== meta.rowCount) {
    diagnostics.simple(
      "warning",
      "count_mismatch",
      stream("FixedMeta"),
      "declared resource count differs from the physical stream",
    );
  }

  const varMetaBytes = optionalStream(container, stream("VarMeta"));
  let varMeta = varMetaBytes && VarMeta.parse(varMetaBytes);
  if (varMeta instanceof Failure) {
    diagnostics.simple(
      "error",
      "record_truncated",
      stream("VarMeta"),
      `resource variable metadata could not be read: ${varMeta.message}`,
    );
    varMeta = undefined;
  }
  const varData = optionalStream(container, stream("Var2Data")) ?? EMPTY;
  // Without variable metadata no resource can be proven live (§9).
  if (!varMeta) return [];

  const fieldMap = FieldMap.forEntity(projectProps, RESOURCE);
  fieldMap.report(RESOURCE, options.preserveUnknownFields, diagnostics);

  const secondaryMetaBytes = optionalStream(container, stream("Fixed2Meta"));
  const secondaryBytes = optionalStream(container, stream("Fixed2Data"));
  const secondaryData = secondaryBytes && decodeMask(secondaryBytes, xorMask);
  const secondaryMeta = secondaryMetaBytes && chooseSecondaryMeta(secondaryMetaBytes, meta.rowCount);
  if (secondaryMeta && secondaryMeta.width !== VERIFIED_SECONDARY_META_WIDTH) {
    diagnostics.simple(
      "warning",
      "unverified_layout",
      stream("Fixed2Meta"),
      "selected resource secondary-metadata row width has no fixture coverage",
    );
  }

  const version = producer.version ?? 14;

  const primaryMax = Math.max(fieldMap.maximum(0), MIN_IDENTITY_WIDTH);
  const secondaryMax = Math.max(fieldMap.maximum(1), MIN_SECONDARY_RECORD_WIDTH);
  const resources: Resource[] = [];
  for (let index = 0; index < meta.rowCount; index += 1) {
    const row = meta.row(index)!;
    const offset = meta.offset(index);
    const primary = fixedRecord(fixedData, meta, index, primaryMax);
    if (!primary) {
      skipped(offset, undefined, "resource record offset is outside FixedData", diagnostics);
      continue;
    }
    if (primary.length < MIN_IDENTITY_WIDTH) continue;
    // The leading rows carry synthetic negative identities and no data.
    if (i32(primary)! < 0) continue;
    const id = uniqueId(fieldMap, primary);
    if ((row[0]! & 0x02) !== 0 && !varMeta.containsOwner(id)) {
      skipped(
        offset,
        id,
        "resource is marked deleted and has no live variable data",
        diagnostics,
      );
      continue;
    }
    const reader = new FieldReader(
      fieldMap,
      RESOURCE,
      {
        primary,
        secondary:
          secondaryMeta && secondaryData
            ? fixedRecord(secondaryData, secondaryMeta.meta, index, secondaryMax)
            : undefined,
        primaryMeta: row,
        secondaryMeta: secondaryMeta?.meta.row(index),
        primaryOffset: offset,
        secondaryOffset: secondaryMeta?.meta.offset(index),
      },
      varMeta,
      varData,
      id,
    );
    const name = reader.nonEmptyText("NAME");
    // Every fixture, including files with no resources at all, carries an
    // internal placeholder row at unique ID zero with no name.
    if (id === 0 && name === undefined) continue;
    reader.reportInvalidFields(diagnostics);
    reader.reportNonFinite(diagnostics);
    resources.push(decodeResource(id, name, reader, calendars, version, options, diagnostics));
  }
  return resources;
}

/**
 * The unique ID, read where the field map places it. Project 2010 stores it
 * first in the record and the display ID second; Project 2013+ stores the
 * two the other way round, and its field map says so. Falls back to the
 * record's leading int when the map does not place it in the primary block.
 */
export function uniqueId(fieldMap: FieldMap, primary: Uint8Array): number {
  const field = fieldMap.get("UNIQUE_ID");
  const mapped = field?.block === 0 ? i32(primary, field.at) : undefined;
  return mapped ?? i32(primary)!;
}

function decodeResource(
  id: number,
  name: string | undefined,
  reader: FieldReader,
  calendars: readonly CalendarOwner[],
  version: number,
  options: ReadOptions,
  diagnostics: Diagnostics,
): Resource {
  const unknown = (field: string, message: string): void => {
    diagnostics.push({
      severity: "warning",
      code: "unknown_value",
      stream: STORAGE,
      entity: { resource: id },
      field: reader.fieldKey(field),
      message,
    });
  };

  const resourceKind = kind(reader.primaryMeta, reader.secondaryMeta, version);
  const standardRate = reader.rate("STANDARD_RATE");
  const overtimeRate = reader.rate("OVERTIME_RATE");
  for (const [field, rate] of [
    ["STANDARD_RATE_UNITS", standardRate],
    ["OVERTIME_RATE_UNITS", overtimeRate],
  ] as const) {
    const message = rate && rateUnitIssue(rate, resourceKind);
    if (message !== undefined) unknown(field, message);
  }
  const { tables, damaged } = readRateTables(id, resourceKind, reader, unknown, diagnostics);

  const accrueRaw = reader.short("ACCRUE_AT");
  const accrueAt = accrueRaw === undefined ? undefined : accrual(accrueRaw);
  if (typeof accrueAt === "object") {
    unknown("ACCRUE_AT", "unknown cost accrual retained as a raw code");
  }
  const base = damaged.length === 0 ? BASE_FIELDS : new Set(BASE_FIELDS);
  if (base !== BASE_FIELDS) for (const name of damaged) base.delete(name);

  return compact<Resource>({
    id,
    display_id: reader.integer("ID"),
    name,
    initials: reader.nonEmptyText("INITIALS"),
    group: reader.nonEmptyText("GROUP"),
    code: reader.nonEmptyText("CODE"),
    email: reader.nonEmptyText("EMAIL_ADDRESS"),
    material_label: reader.nonEmptyText("MATERIAL_LABEL"),
    guid: reader.guid("GUID"),
    kind: resourceKind,
    calendar: calendars.find((calendar) => calendar.resource === id)?.id,
    max_units: reader.units("MAX_UNITS"),
    peak_units: reader.units("PEAK"),
    standard_rate: standardRate,
    overtime_rate: overtimeRate,
    cost_per_use: reader.cost("COST_PER_USE"),
    rate_tables: tables.length === 0 ? undefined : tables,
    accrue_at: accrueAt,
    available_from: reader.date("AVAILABLE_FROM"),
    available_to: reader.date("AVAILABLE_TO"),
    work: reader.work("WORK"),
    actual_work: reader.work("ACTUAL_WORK"),
    remaining_work: reader.work("REMAINING_WORK"),
    overtime_work: reader.work("OVERTIME_WORK"),
    cost: reader.cost("COST"),
    actual_cost: reader.cost("ACTUAL_COST"),
    remaining_cost: reader.cost("REMAINING_COST"),
    notes: notes(reader.bytes("NOTES")),
    extended: reader.extended(base, options),
  });
}

/**
 * Reads the stored rate tables. `damaged` names the fields of those that could
 * not be read, whose bytes stay in `extended`.
 */
function readRateTables(
  id: number,
  resourceKind: ResourceKind,
  reader: FieldReader,
  unknown: (field: string, message: string) => void,
  diagnostics: Diagnostics,
): { tables: CostRateTable[]; damaged: string[] } {
  const tables: CostRateTable[] = [];
  const damaged: string[] = [];
  for (const [name, table] of RATE_TABLE_FIELDS) {
    const payload = reader.bytes(name);
    if (!payload) continue;
    const rows = rates(payload);
    if (!rows) {
      diagnostics.push({
        severity: "warning",
        code: "count_mismatch",
        stream: STORAGE,
        entity: { resource: id },
        field: reader.fieldKey(name),
        message:
          "cost rate table declares no rows or more than it stores; the table is not decoded",
      });
      damaged.push(name);
      continue;
    }
    for (const row of rows) {
      for (const rate of [row.standard_rate, row.overtime_rate]) {
        const message = rate && rateUnitIssue(rate, resourceKind);
        if (message !== undefined) unknown(name, message);
      }
      if (!row.standard_rate || !row.overtime_rate || !row.cost_per_use) unknown(name, NON_FINITE);
    }
    tables.push({ id: table, rates: rows });
  }
  return { tables, damaged };
}

/** What is wrong with a rate's unit, if anything. */
function rateUnitIssue(rate: Rate, resourceKind: ResourceKind): string | undefined {
  if (typeof rate.unit === "object") return "unknown rate unit retained as a raw code";
  // Project stores code 8 only for material and cost resources.
  return rate.unit === "flat" && resourceKind === "work"
    ? "work resource stores a flat rate unit"
    : undefined;
}

/**
 * Resource type comes from metadata bits rather than a mapped scalar (§9).
 * The work test moved between producer generations; the cost/material bit in
 * the secondary row did not.
 */
export function kind(
  primaryMeta: Uint8Array,
  secondaryMeta: Uint8Array | undefined,
  version: number,
): ResourceKind {
  const work =
    version === 14 ? ((primaryMeta[9] ?? 0) & 0x02) !== 0 : ((primaryMeta[12] ?? 0) & 0x10) !== 0;
  if (work) return "work";
  return ((secondaryMeta?.[8] ?? 0) & 0x10) !== 0 ? "cost" : "material";
}

function chooseSecondaryMeta(
  bytes: Uint8Array,
  expected: number,
): { width: number; meta: FixedMeta } | undefined {
  let best: { width: number; meta: FixedMeta; distance: number } | undefined;
  for (let width = 50; width <= 51; width += 1) {
    const meta = FixedMeta.parse(bytes, width);
    if (meta instanceof Failure) continue;
    const distance = Math.abs(meta.rowCount - expected);
    if (!best || distance < best.distance) best = { width, meta, distance };
  }
  return best;
}

function skipped(
  offset: number | undefined,
  id: number | undefined,
  message: string,
  diagnostics: Diagnostics,
): void {
  diagnostics.push({
    severity: "error",
    code: "record_skipped",
    stream: `${STORAGE}/FixedData`,
    offset,
    entity: id === undefined ? undefined : { resource: id },
    message,
  });
}
