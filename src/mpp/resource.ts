// Resources, `mpp-14.md` §9.
//
// Resources reuse the task reader's field-map machinery. What is specific to
// them is the row-liveness rule, the metadata-driven work/material/cost
// distinction, and the calendar association, which comes from the calendar
// table rather than from a mapped field.

import type { Diagnostics } from "../diagnostics.js";
import { Failure } from "../error.js";
import type { Accrual, Producer, Resource, ResourceKind } from "../types.js";
import type { Container } from "./cfb.js";
import { FieldMap, RESOURCE } from "./fieldmap.js";
import { FieldReader } from "./fields.js";
import type { Props } from "./props.js";
import { EMPTY, i32, isFinite } from "./scalars.js";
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

const ACCRUALS: Readonly<Record<number, Accrual>> = { 1: "start", 2: "end", 3: "prorated" };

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
  if (version > 14) {
    diagnostics.simple(
      "warning",
      "unverified_layout",
      stream("FixedMeta"),
      "resource type metadata layout for this producer version has no fixture coverage",
    );
  }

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
    const id = i32(primary)!;
    // The leading rows carry synthetic negative identities and no data.
    if (id < 0) continue;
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
    resources.push(decodeResource(id, name, reader, calendars, version, options, diagnostics));
  }
  return resources;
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

  const accrueRaw = reader.short("ACCRUE_AT");
  let accrueAt: Accrual | undefined;
  if (accrueRaw !== undefined) {
    accrueAt = ACCRUALS[accrueRaw];
    if (accrueAt === undefined) {
      accrueAt = { unknown: accrueRaw };
      unknown("ACCRUE_AT", "unknown cost accrual retained as a raw code");
    }
  }
  const work = reader.work("WORK");
  const cost = reader.cost("COST");
  const maxUnits = reader.units("MAX_UNITS");
  const standardRate = reader.rate("STANDARD_RATE");
  for (const [field, value] of [
    ["WORK", work],
    ["COST", cost],
    ["MAX_UNITS", maxUnits],
    ["STANDARD_RATE", standardRate],
  ] as const) {
    if (value && !isFinite(value)) {
      unknown(field, "non-finite numeric value retained by raw bit pattern");
    }
  }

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
    kind: kind(reader.primaryMeta, reader.secondaryMeta, version),
    calendar: calendars.find((calendar) => calendar.resource === id)?.id,
    max_units: maxUnits,
    peak_units: reader.units("PEAK"),
    standard_rate: standardRate,
    overtime_rate: reader.rate("OVERTIME_RATE"),
    cost_per_use: reader.cost("COST_PER_USE"),
    accrue_at: accrueAt,
    available_from: reader.date("AVAILABLE_FROM"),
    available_to: reader.date("AVAILABLE_TO"),
    work,
    actual_work: reader.work("ACTUAL_WORK"),
    remaining_work: reader.work("REMAINING_WORK"),
    overtime_work: reader.work("OVERTIME_WORK"),
    cost,
    actual_cost: reader.cost("ACTUAL_COST"),
    remaining_cost: reader.cost("REMAINING_COST"),
    notes: notes(reader.bytes("NOTES")),
    extended: reader.extended(BASE_FIELDS, options),
  });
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
