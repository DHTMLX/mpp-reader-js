// Assignments (§11).
//
// Assignments reuse the field-map machinery of tasks and resources. What is
// specific to them is the ordered set of row rules: stale metadata rows past
// the declared count repeat earlier rows, the null resource marks a task
// without resources, and a row is only kept when its task and resource were
// decoded. Timephased payloads (§12) are not interpreted; they stay in
// `extended` as binary like any other unmapped field.

import type { Diagnostics } from "../diagnostics.js";
import { Failure } from "../error.js";
import type { Assignment, Severity } from "../types.js";
import type { Container } from "./cfb.js";
import { ASSIGNMENT, FieldMap } from "./fieldmap.js";
import { FieldReader } from "./fields.js";
import { VARIABLE_SUBSTITUTIONS } from "./generated/index.js";
import type { Props } from "./props.js";
import { EMPTY, hasUnknownUnit, i32, rateScale, rateTableId } from "./scalars.js";
import { compact, decodeMask, notes, type ReadOptions } from "./shared.js";
import { fixedRecord, FixedMeta, VarMeta } from "./table.js";

const STORAGE = "   114/TBkndAssn";
const PRIMARY_META_ROW_WIDTH = 34;
const SECONDARY_META_ROW_WIDTH = 53;
const PRIMARY_RECORD_WIDTH = 110;
const SECONDARY_RECORD_WIDTH = 48;
const MIN_IDENTITY_WIDTH = 12;
/** The resource unique ID of a task that has no resource assigned. */
const NULL_RESOURCE = -65_535;

/**
 * Base properties are read into typed fields; everything else the field map
 * yields lands in `extended`.
 */
const BASE_FIELDS = new Set([
  "UNIQUE_ID",
  "TASK_UNIQUE_ID",
  "RESOURCE_UNIQUE_ID",
  "GUID",
  "ASSIGNMENT_UNITS",
  "START",
  "FINISH",
  "WORK",
  "ACTUAL_WORK",
  "REMAINING_WORK",
  "OVERTIME_WORK",
  "COST",
  "ACTUAL_COST",
  "REMAINING_COST",
  "LEVELING_DELAY",
  "LEVELING_DELAY_UNITS",
  "DELAY",
  "COST_RATE_TABLE",
  "VARIABLE_RATE_UNITS",
  "NOTES",
]);
const BASE_FIELDS_BUT_SCALE = new Set([...BASE_FIELDS].filter((name) => name !== "VARIABLE_RATE_UNITS"));

/**
 * Reads `   114/TBkndAssn` in `FixedMeta` row order. Must run after tasks and
 * resources (§17): every assignment is validated against both sets.
 *
 * The table is optional and decoded last, so damage to it never fails the
 * read (`malformed` is reserved for damage that keeps the entity tables
 * out of reach): an unreadable primary stream yields no assignments and an
 * `error`, an unreadable secondary stream only loses the GUIDs.
 */
export function readAssignments(
  container: Container,
  projectProps: Props,
  tasks: readonly { id: number }[],
  resources: readonly { id: number }[],
  xorMask: number,
  options: ReadOptions,
  diagnostics: Diagnostics,
): Assignment[] {
  const stream = (name: string): string => `${STORAGE}/${name}`;
  const read = (name: string, severity: Severity): Uint8Array | undefined => {
    const bytes = container.stream(stream(name));
    if (!(bytes instanceof Failure)) return bytes;
    diagnostics.simple(
      severity,
      "record_truncated",
      stream(name),
      `assignment stream could not be read: ${bytes.message}`,
    );
    return undefined;
  };
  const metaBytes = read("FixedMeta", "error");
  const fixedBytes = read("FixedData", "error");
  if (!metaBytes || !fixedBytes) return [];
  const fixedData = decodeMask(fixedBytes, xorMask);
  const meta = FixedMeta.parse(metaBytes, PRIMARY_META_ROW_WIDTH);
  if (meta instanceof Failure) {
    diagnostics.simple(
      "error",
      "record_truncated",
      stream("FixedMeta"),
      `assignment metadata could not be read: ${meta.message}`,
    );
    return [];
  }
  if (meta.declaredCount !== meta.rowCount) {
    diagnostics.simple(
      "warning",
      "count_mismatch",
      stream("FixedMeta"),
      "declared assignment count differs from the physical stream",
    );
  }

  // Without variable metadata no assignment can be proven live (§11).
  const varMetaBytes = read("VarMeta", "error");
  if (!varMetaBytes) {
    if (meta.rowCount > 0) {
      diagnostics.simple(
        "warning",
        "record_skipped",
        stream("VarMeta"),
        `assignment variable metadata is absent; ${meta.rowCount} metadata rows not decoded`,
      );
    }
    return [];
  }
  const varMeta = VarMeta.parse(varMetaBytes);
  if (varMeta instanceof Failure) {
    diagnostics.simple(
      "error",
      "record_truncated",
      stream("VarMeta"),
      `assignment variable metadata could not be read: ${varMeta.message}`,
    );
    return [];
  }
  const varData = read("Var2Data", "error") ?? EMPTY;

  const fieldMap = FieldMap.forEntity(projectProps, ASSIGNMENT);
  fieldMap.report(ASSIGNMENT, options.preserveUnknownFields, diagnostics);

  // The secondary streams are optional (§11); without them every
  // assignment is still decoded, only without its GUIDs.
  const secondaryMetaBytes = read("Fixed2Meta", "warning");
  const secondaryBytes = read("Fixed2Data", "warning");
  const secondaryData = secondaryBytes && decodeMask(secondaryBytes, xorMask);
  let secondaryMeta: FixedMeta | undefined;
  if (secondaryMetaBytes) {
    const parsed = FixedMeta.parse(secondaryMetaBytes, SECONDARY_META_ROW_WIDTH);
    if (parsed instanceof Failure) {
      diagnostics.simple(
        "warning",
        "record_truncated",
        stream("Fixed2Meta"),
        `assignment secondary metadata could not be read: ${parsed.message}`,
      );
    } else if (
      (secondaryMetaBytes.length - 16) % SECONDARY_META_ROW_WIDTH === 0 &&
      parsed.rowCount === meta.rowCount
    ) {
      secondaryMeta = parsed;
    } else {
      // 53 is the only width the corpus shows. Another width would shift
      // every row's offset, pairing each assignment with a foreign record,
      // so no pairing beats a wrong one.
      diagnostics.simple(
        "warning",
        "unverified_layout",
        stream("Fixed2Meta"),
        "assignment secondary metadata does not fit the verified 53-byte rows; " +
          "assignments are decoded without their secondary records",
      );
    }
  }

  const primaryMax = Math.max(fieldMap.maximum(0), PRIMARY_RECORD_WIDTH);
  const secondaryMax = Math.max(fieldMap.maximum(1), SECONDARY_RECORD_WIDTH);
  const taskIds = new Set(tasks.map((task) => task.id));
  const resourceIds = new Set(resources.map((resource) => resource.id));
  const seenIds = new Set<number>();
  const seenPairs = new Set<string>();
  const variableKeys = new Set<number>();
  for (const field of fieldMap.fields) {
    if (field.block < 0) variableKeys.add(field.at);
  }
  const assignments: Assignment[] = [];
  for (let index = 0; index < meta.rowCount; index += 1) {
    const row = meta.row(index)!;
    // Rule 1: a non-zero leading byte marks a row that is not live.
    if (row[0] !== 0) continue;
    const offset = meta.offset(index);
    const primary = fixedRecord(fixedData, meta, index, primaryMax);
    if (!primary || primary.length < MIN_IDENTITY_WIDTH) {
      skipped(
        offset,
        undefined,
        "error",
        "assignment record is outside FixedData or too short for its identity",
        diagnostics,
      );
      continue;
    }
    const id = i32(primary, 0)!;
    const task = i32(primary, 4)!;
    const resource = i32(primary, 8)!;
    // Rule 2: no variable data, no live assignment.
    if (!varMeta.containsOwner(id)) continue;
    // Rule 3: a task without resources.
    if (resource === NULL_RESOURCE) continue;
    // Rule 4: a stale row repeating an earlier unique ID.
    if (seenIds.has(id)) continue;
    seenIds.add(id);
    let rejection: string | undefined;
    if (!taskIds.has(task)) {
      rejection = "assignment refers to a task the file does not contain";
    } else if (!resourceIds.has(resource)) {
      rejection = "assignment refers to a resource the file does not contain";
    } else if (seenPairs.has(`${task}:${resource}`)) {
      rejection = "assignment repeats the task and resource of an earlier assignment";
    } else {
      seenPairs.add(`${task}:${resource}`);
    }
    if (rejection !== undefined) {
      skipped(offset, id, "warning", rejection, diagnostics);
      continue;
    }

    const reader = new FieldReader(
      fieldMap,
      ASSIGNMENT,
      {
        primary,
        secondary:
          secondaryMeta && secondaryData
            ? fixedRecord(secondaryData, secondaryMeta, index, secondaryMax)
            : undefined,
        primaryMeta: row,
        secondaryMeta: secondaryMeta?.row(index),
        primaryOffset: offset,
        secondaryOffset: secondaryMeta?.offset(index),
      },
      varMeta,
      varData,
      id,
    );
    reader.reportInvalidFields(diagnostics);
    reader.reportNonFinite(diagnostics);
    assignments.push(decodeAssignment(id, task, resource, reader, options, diagnostics));
    reportUnaddressedKeys(varMeta, id, variableKeys, diagnostics);
  }
  return assignments;
}

function decodeAssignment(
  id: number,
  task: number,
  resource: number,
  reader: FieldReader,
  options: ReadOptions,
  diagnostics: Diagnostics,
): Assignment {
  const unknown = (field: string, message: string): void => {
    diagnostics.push({
      severity: "warning",
      code: "unknown_value",
      stream: STORAGE,
      entity: { assignment: id },
      field: reader.fieldKey(field),
      message,
    });
  };

  const units = reader.units("ASSIGNMENT_UNITS");
  const work = reader.work("WORK");
  const actualWork = reader.work("ACTUAL_WORK");
  const remainingWork = reader.work("REMAINING_WORK");
  const overtimeWork = reader.work("OVERTIME_WORK");
  const cost = reader.cost("COST");
  const actualCost = reader.cost("ACTUAL_COST");
  const remainingCost = reader.cost("REMAINING_COST");
  const levelingDelay = reader.duration("LEVELING_DELAY");
  const delay = reader.duration("DELAY");

  const rateTableRaw = reader.short("COST_RATE_TABLE");
  const rateTable = rateTableRaw === undefined ? undefined : rateTableId(rateTableRaw);
  if (typeof rateTable === "object") {
    unknown("COST_RATE_TABLE", "unknown cost rate table retained as a raw code");
  }
  const scaleRaw = reader.short("VARIABLE_RATE_UNITS");
  const scale = scaleRaw === undefined ? undefined : rateScale(scaleRaw);
  // A scale with no meaning has no typed value; its code stays in `extended`.
  const unknownScale = scaleRaw !== undefined && scale === undefined;
  if (unknownScale) {
    unknown("VARIABLE_RATE_UNITS", "unknown rate scale; the scale is left absent");
  }
  for (const [field, duration] of [
    ["LEVELING_DELAY", levelingDelay],
    ["DELAY", delay],
  ] as const) {
    if (hasUnknownUnit(duration)) unknown(field, "unknown duration unit retained as a raw code");
  }

  return compact<Assignment>({
    id,
    task,
    resource,
    guid: reader.guid("GUID"),
    units,
    start: reader.date("START"),
    finish: reader.date("FINISH"),
    work,
    actual_work: actualWork,
    remaining_work: remainingWork,
    overtime_work: overtimeWork,
    cost,
    actual_cost: actualCost,
    remaining_cost: remainingCost,
    leveling_delay: levelingDelay,
    delay,
    rate_table: rateTable,
    rate_scale: scale === "fixed" ? undefined : scale,
    notes: notes(reader.bytes("NOTES")),
    extended: reader.extended(unknownScale ? BASE_FIELDS_BUT_SCALE : BASE_FIELDS, options),
  });
}

function skipped(
  offset: number | undefined,
  id: number | undefined,
  severity: Severity,
  message: string,
  diagnostics: Diagnostics,
): void {
  diagnostics.push({
    severity,
    code: "record_skipped",
    stream: `${STORAGE}/FixedData`,
    offset,
    entity: id === undefined ? undefined : { assignment: id },
    message,
  });
}

/**
 * A variable payload no descriptor addresses has no key to land under in
 * `extended`; it is reported instead of vanishing. A key from
 * `VARIABLE_SUBSTITUTIONS` is one the field map does not apply yet.
 */
function reportUnaddressedKeys(
  varMeta: VarMeta,
  id: number,
  addressed: ReadonlySet<number>,
  diagnostics: Diagnostics,
): void {
  for (const key of varMeta.keys(id)) {
    if (addressed.has(key)) continue;
    const substitution = VARIABLE_SUBSTITUTIONS.find(
      (entry) => entry[0] === "Assignment" && entry[2] === key,
    );
    const note = substitution ? ` (runtime key of ${substitution[1]})` : "";
    // No entity: the diagnostic aggregates over every assignment carrying the key.
    diagnostics.push({
      severity: "warning",
      code: "opaque_content",
      stream: `${STORAGE}/VarMeta`,
      message: `assignment variable payload key ${key}${note} has no field-map descriptor and is not decoded`,
    });
  }
}
