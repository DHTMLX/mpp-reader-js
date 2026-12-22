// Tasks (§8).

import type { Diagnostics } from "../diagnostics.js";
import { Failure, malformed } from "../error.js";
import type {
  Constraint,
  ConstraintKind,
  Extended,
  Producer,
  Scheduling,
  Task,
  TaskType,
  Value,
} from "../types.js";
import type { Container } from "./cfb.js";
import { FieldMap, TASK, type Field } from "./fieldmap.js";
import { FieldReader } from "./fields.js";
import { TASK_TYPES, type Props } from "./props.js";
import { accrual, hasUnknownUnit, i32, u32 } from "./scalars.js";
import {
  compact,
  decodeMask,
  notes,
  optionalStream,
  type Draft,
  type ReadOptions,
} from "./shared.js";
import { fixedRecord, FixedMeta, VarMeta } from "./table.js";

const STORAGE = "   114/TBkndTask";
const PRIMARY_META_ROW_WIDTH = 47;
const ADMINISTRATIVE_ROWS = 3;
const MIN_IDENTITY_WIDTH = 8;
const EXACT_NULL_RECORD_WIDTH = 16;
const MIN_SECONDARY_RECORD_WIDTH = 24;
const REQUIRED_RECORD_NUMERATOR = 3;
const REQUIRED_RECORD_DENOMINATOR = 4;
/**
 * Secondary-metadata row widths with fixture coverage: 92 in the Project
 * 2010 and 2013 fixtures, 93 in the Project 16.0 fixtures 09 and 10.
 */
const VERIFIED_SECONDARY_META_WIDTHS = [92, 93];
/**
 * The boolean field whose metadata bit is set on a collapsed summary (§8.3),
 * and its bit in a Project 2010 field map, used when a file stores no map.
 */
const COLLAPSED_FIELD = 0x0b40_00d3;
const COLLAPSED_FALLBACK_BIT = 33;

/** Base properties are typed fields; every other mapped field is extended. */
const BASE_FIELDS = new Set([
  "UNIQUE_ID",
  "ID",
  "PARENT_TASK_UNIQUE_ID",
  "OUTLINE_LEVEL",
  "NAME",
  "WBS",
  "GUID",
  "SCHEDULED_START",
  "SCHEDULED_FINISH",
  "SCHEDULED_DURATION",
  "START",
  "FINISH",
  "MANUAL_DURATION",
  "ACTUAL_START",
  "ACTUAL_FINISH",
  "CONSTRAINT_TYPE",
  "CONSTRAINT_DATE",
  "DEADLINE",
  "WORK",
  "COST",
  "FIXED_COST",
  "FIXED_COST_ACCRUAL",
  "PERCENT_COMPLETE",
  "PERCENT_WORK_COMPLETE",
  "PRIORITY",
  "TYPE",
  "LEVELING_DELAY",
  "LEVELING_DELAY_UNITS",
  "CALENDAR_UNIQUE_ID",
  "NOTES",
]);

const CONSTRAINT_KINDS: readonly ConstraintKind[] = [
  "as_soon_as_possible",
  "as_late_as_possible",
  "must_start_on",
  "must_finish_on",
  "start_no_earlier_than",
  "start_no_later_than",
  "finish_no_earlier_than",
  "finish_no_later_than",
  "start_on",
  "finish_on",
];

type TaskDraft = Draft<Task> & { id: number; extended: Extended };

interface Candidate {
  index: number;
  /** The display-order key, an unsigned 64-bit value in two halves. */
  orderHigh: number;
  orderLow: number;
  task: TaskDraft;
  preferred: boolean;
}

export function readTasks(
  container: Container,
  projectProps: Props,
  producer: Producer,
  xorMask: number,
  options: ReadOptions,
  diagnostics: Diagnostics,
): Task[] {
  const stream = (name: string): string => `${STORAGE}/${name}`;
  const fixedMetaBytes = required(container, stream("FixedMeta"));
  const fixedData = decodeMask(required(container, stream("FixedData")), xorMask);
  const meta = FixedMeta.parse(fixedMetaBytes, PRIMARY_META_ROW_WIDTH);
  if (meta instanceof Failure) throw malformed(meta.message, stream("FixedMeta"));
  if (meta.declaredCount !== meta.rowCount) {
    diagnostics.simple(
      "warning",
      "count_mismatch",
      stream("FixedMeta"),
      "declared fixed-record count differs from the physical stream",
    );
  }

  const varMetaBytes = required(container, stream("VarMeta"));
  const varData = required(container, stream("Var2Data"));
  const varMeta = VarMeta.parse(varMetaBytes);
  if (varMeta instanceof Failure) throw malformed(varMeta.message, stream("VarMeta"));
  if (varMeta.declaredCount > Math.floor(Math.max(varMetaBytes.length - 24, 0) / 12)) {
    diagnostics.simple(
      "warning",
      "count_mismatch",
      stream("VarMeta"),
      "declared variable-entry count exceeds the physical stream",
    );
  }
  if (varMeta.declaredSize > varData.length) {
    diagnostics.simple(
      "warning",
      "count_mismatch",
      stream("Var2Data"),
      "declared variable-data size exceeds the physical stream",
    );
  }

  const fieldMap = FieldMap.forEntity(projectProps, TASK);
  fieldMap.report(TASK, options.preserveUnknownFields, diagnostics);

  const secondaryMetaBytes = optionalStream(container, stream("Fixed2Meta"));
  const secondaryBytes = optionalStream(container, stream("Fixed2Data"));
  const secondaryData = secondaryBytes && decodeMask(secondaryBytes, xorMask);
  const secondaryMeta = secondaryMetaBytes && chooseSecondaryMeta(secondaryMetaBytes, meta.rowCount);

  if (secondaryMetaBytes && secondaryData) {
    if (!secondaryMeta) {
      diagnostics.simple(
        "error",
        "record_truncated",
        stream("Fixed2Meta"),
        "task secondary metadata is present but has no usable row layout",
      );
    }
  } else if (secondaryMetaBytes || secondaryData) {
    diagnostics.simple(
      "error",
      "record_truncated",
      STORAGE,
      "task secondary metadata and data streams are incomplete",
    );
  } else if (fieldMap.maximum(1) > 0) {
    diagnostics.simple(
      "error",
      "record_truncated",
      STORAGE,
      "task secondary metadata and data streams are absent",
    );
  }

  if (secondaryMeta && !VERIFIED_SECONDARY_META_WIDTHS.includes(secondaryMeta.width)) {
    diagnostics.simple(
      "warning",
      "unverified_layout",
      stream("Fixed2Meta"),
      "selected task secondary-metadata row width has no fixture coverage",
    );
  }

  const version = producer.version ?? 14;
  const primaryMax = Math.max(fieldMap.maximum(0), EXACT_NULL_RECORD_WIDTH);
  const secondaryMax = Math.max(fieldMap.maximum(1), MIN_SECONDARY_RECORD_WIDTH);
  const candidates = new Map<number, Candidate>();
  for (let index = ADMINISTRATIVE_ROWS; index < meta.rowCount; index += 1) {
    const row = meta.row(index)!;
    const offset = meta.offset(index);
    const primary = fixedRecord(fixedData, meta, index, primaryMax);
    if (!primary) {
      skipped(offset, undefined, "primary record offset is outside FixedData", diagnostics);
      continue;
    }
    if (primary.length < MIN_IDENTITY_WIDTH) {
      skipped(
        offset,
        undefined,
        "primary task record is too short to contain identity",
        diagnostics,
      );
      continue;
    }
    const deleted = (row[0]! & 0x02) !== 0;
    const secondary =
      secondaryMeta && secondaryData
        ? fixedRecord(secondaryData, secondaryMeta.meta, index, secondaryMax)
        : undefined;
    const unbound = new FieldReader(
      fieldMap,
      TASK,
      {
        primary,
        secondary,
        primaryMeta: row,
        secondaryMeta: secondaryMeta?.meta.row(index),
        primaryOffset: offset,
        secondaryOffset: secondaryMeta?.meta.offset(index),
      },
      varMeta,
      varData,
      0,
    );
    // The owner is unknown until UNIQUE_ID is decoded; fall back to the
    // record's leading i32 when the field map does not place it.
    const id = unbound.integer("UNIQUE_ID") ?? i32(primary)!;
    const reader = unbound.withOwner(id);
    const isNull = primary.length === EXACT_NULL_RECORD_WIDTH || isNullPlaceholder(reader);
    if (
      !isNull &&
      primary.length * REQUIRED_RECORD_DENOMINATOR < primaryMax * REQUIRED_RECORD_NUMERATOR
    ) {
      skipped(offset, id, "primary task record is undersized for its field map", diagnostics);
      continue;
    }
    if (deleted && !varMeta.containsOwner(id)) {
      skipped(offset, id, "task is marked deleted and has no live variable data", diagnostics);
      continue;
    }

    if (!isNull) reader.reportInvalidFields(diagnostics);
    reader.reportNonFinite(diagnostics);

    // The secondary record carries the display-order key; without it the
    // physical row order stands in.
    const ordered = secondary !== undefined && secondary.length >= 24;
    const candidate: Candidate = {
      index,
      orderHigh: ordered ? u32(secondary, 20)! : 0,
      orderLow: ordered ? u32(secondary, 16)! : index,
      task: decodeTask(id, reader, version, options, diagnostics),
      preferred: (row[0]! & 0x04) !== 0,
    };
    const previous = candidates.get(id);
    if (previous) {
      diagnostics.push({
        severity: "warning",
        code: "duplicate_key",
        stream: stream("FixedData"),
        offset,
        entity: { task: id },
        message: "duplicate task identity resolved by metadata and physical order",
      });
      if (previous.preferred && !candidate.preferred) continue;
    }
    candidates.set(id, candidate);
  }

  const ordered = [...candidates.values()].sort(
    (a, b) => a.orderHigh - b.orderHigh || a.orderLow - b.orderLow || a.index - b.index,
  );
  const tasks = ordered.map((candidate) => candidate.task);
  for (const task of tasks) {
    if (task.parent !== undefined && (task.parent === task.id || !candidates.has(task.parent))) {
      task.parent = undefined;
    }
  }
  applyOutlineState(tasks);
  return tasks.map((task) => compact<Task>(task));
}

/**
 * `summary` and `open` are presence-only: a task that is some task's parent
 * is a summary, and only a summary keeps its expanded state.
 */
export function applyOutlineState(tasks: Pick<TaskDraft, "id" | "parent" | "summary" | "open">[]): void {
  const summaryIds = new Set<number>();
  for (const task of tasks) {
    if (task.parent !== undefined) summaryIds.add(task.parent);
  }
  for (const task of tasks) {
    if (summaryIds.has(task.id)) task.summary = true;
    else task.open = undefined;
  }
}

const PLACEHOLDER_DATES = ["SCHEDULED_START", "SCHEDULED_FINISH", "START", "FINISH", "CREATED"];

/** A row whose name and every date are readable but hold nothing. */
function isNullPlaceholder(reader: FieldReader): boolean {
  return (
    reader.isReadable("NAME") &&
    PLACEHOLDER_DATES.every((name) => reader.isReadable(name)) &&
    !reader.text("NAME") &&
    PLACEHOLDER_DATES.every((name) => reader.date(name) === undefined)
  );
}

function decodeTask(
  id: number,
  reader: FieldReader,
  version: number,
  options: ReadOptions,
  diagnostics: Diagnostics,
): TaskDraft {
  const primaryMeta = reader.primaryMeta;
  const secondaryFlags = reader.secondaryMeta?.[8];
  const unknown = (name: string, message: string): void => {
    diagnostics.push({
      severity: "warning",
      code: "unknown_value",
      stream: STORAGE,
      entity: { task: id },
      field: reader.fieldKey(name),
      message,
    });
  };

  const parent = reader.integer("PARENT_TASK_UNIQUE_ID");
  const outlineLevel = reader.short("OUTLINE_LEVEL");
  const collapsed = reader.metaBit(COLLAPSED_FIELD, COLLAPSED_FALLBACK_BIT);

  const manual =
    secondaryFlags === undefined
      ? undefined
      : (secondaryFlags & (version === 14 ? 0x08 : 0x80)) !== 0;
  const scheduling: Scheduling | undefined =
    manual === undefined ? undefined : manual ? "manual" : "auto";
  const active =
    secondaryFlags === undefined
      ? undefined
      : (secondaryFlags & (version === 14 ? 0x04 : 0x40)) !== 0;
  const milestoneFlags = primaryMeta[version === 14 ? 8 : 10];
  const milestone =
    milestoneFlags === undefined
      ? undefined
      : (milestoneFlags & (version === 14 ? 0x20 : 0x02)) !== 0;

  // A manually scheduled task shows its own dates; an automatic one shows
  // the scheduled dates. Either falls back to the other.
  const prefer = <T>(scheduled: T | undefined, own: T | undefined): T | undefined =>
    manual === true ? (own ?? scheduled) : (scheduled ?? own);
  const scheduledDuration = reader.duration("SCHEDULED_DURATION");
  const manualDuration = reader.duration("MANUAL_DURATION");
  const levelingDelay = reader.duration("LEVELING_DELAY");
  for (const [name, duration] of [
    ["SCHEDULED_DURATION", scheduledDuration],
    ["MANUAL_DURATION", manualDuration],
    ["LEVELING_DELAY", levelingDelay],
  ] as const) {
    if (hasUnknownUnit(duration)) unknown(name, "unknown duration unit retained as a raw code");
  }

  const constraintRaw = reader.short("CONSTRAINT_TYPE");
  let constraint: Constraint | undefined;
  if (constraintRaw !== undefined) {
    const kind = CONSTRAINT_KINDS[constraintRaw];
    if (kind === undefined) {
      unknown("CONSTRAINT_TYPE", "unknown constraint type retained as a raw code");
    }
    constraint = compact<Constraint>({
      kind: kind ?? { unknown: constraintRaw },
      date: reader.date("CONSTRAINT_DATE"),
    });
  }

  const work = reader.work("WORK");
  const cost = reader.cost("COST");
  const fixedCost = reader.cost("FIXED_COST");
  const accrualRaw = reader.short("FIXED_COST_ACCRUAL");
  const fixedCostAccrual = accrualRaw === undefined ? undefined : accrual(accrualRaw);
  if (typeof fixedCostAccrual === "object") {
    unknown("FIXED_COST_ACCRUAL", "unknown cost accrual retained as a raw code");
  }

  const percentComplete = reader.short("PERCENT_COMPLETE");
  if (percentComplete !== undefined && !inRange(percentComplete, 0, 100)) {
    unknown("PERCENT_COMPLETE", "out-of-range percentage retained");
  }
  const percentWorkComplete = reader.short("PERCENT_WORK_COMPLETE");
  if (percentWorkComplete !== undefined && !inRange(percentWorkComplete, 0, 100)) {
    unknown("PERCENT_WORK_COMPLETE", "out-of-range percentage retained");
  }

  const priority = reader.short("PRIORITY");
  const taskTypeRaw = reader.short("TYPE");
  let taskType: TaskType | undefined;
  if (taskTypeRaw !== undefined) {
    taskType = TASK_TYPES[taskTypeRaw];
    if (taskType === undefined) {
      taskType = { unknown: taskTypeRaw };
      unknown("TYPE", "unknown task type retained as a raw code");
    }
  }
  const calendar = reader.integer("CALENDAR_UNIQUE_ID");

  const extended = reader.extended(BASE_FIELDS, options, (field, value) => {
    const message = extendedUnknownValue(field, value);
    if (message !== undefined) {
      diagnostics.push({
        severity: "warning",
        code: "unknown_value",
        stream: STORAGE,
        entity: { task: id },
        field: field.key,
        message,
      });
    }
  });
  if (options.includeCustomFlags) populateMetadataFlags(extended, primaryMeta, version);

  return {
    id,
    display_id: reader.integer("ID"),
    parent: parent !== undefined && parent > 0 ? parent : undefined,
    outline_level: outlineLevel !== undefined && outlineLevel >= 0 ? outlineLevel : undefined,
    name: reader.text("NAME"),
    wbs: reader.text("WBS"),
    guid: reader.guid("GUID"),
    scheduling,
    start: prefer(reader.date("SCHEDULED_START"), reader.date("START")),
    finish: prefer(reader.date("SCHEDULED_FINISH"), reader.date("FINISH")),
    duration: prefer(scheduledDuration, manualDuration),
    actual_start: reader.date("ACTUAL_START"),
    actual_finish: reader.date("ACTUAL_FINISH"),
    constraint,
    deadline: reader.date("DEADLINE"),
    work,
    cost,
    fixed_cost: fixedCost,
    fixed_cost_accrual: fixedCostAccrual,
    percent_complete: percentComplete === undefined ? undefined : { raw: percentComplete },
    percent_work_complete:
      percentWorkComplete === undefined ? undefined : { raw: percentWorkComplete },
    task_type: taskType,
    effort_driven: effortDriven(primaryMeta, version),
    leveling_delay: levelingDelay,
    priority: priority === undefined ? undefined : { raw: priority },
    calendar: calendar !== undefined && calendar > 0 ? calendar : undefined,
    milestone,
    summary: undefined,
    // The stored bit means collapsed, so its absence is the expanded state.
    open: collapsed === false ? true : undefined,
    active,
    notes: notes(reader.bytes("NOTES")),
    extended,
  };
}

/**
 * The effort-driven bit in primary metadata: +11 `0x10` for Project 2010, +13
 * `0x08` for Project 2013 and later.
 */
export function effortDriven(primaryMeta: Uint8Array, version: number): boolean | undefined {
  const flags = primaryMeta[version === 14 ? 11 : 13];
  return flags === undefined ? undefined : (flags & (version === 14 ? 0x10 : 0x08)) !== 0;
}

const inRange = (value: number, low: number, high: number): boolean =>
  value >= low && value <= high;

/** Why an extended value is suspect, when it is. */
export function extendedUnknownValue(field: Field, value: Value): string | undefined {
  switch (value.type) {
    case "duration":
      return hasUnknownUnit(value) ? "unknown duration unit retained as a raw code" : undefined;
    case "integer":
      return isUnknownEnumeration(field.dataType, value.raw)
        ? "unknown enumeration value retained as a raw code"
        : undefined;
    default:
      return undefined;
  }
}

function isUnknownEnumeration(dataType: string, raw: number): boolean {
  switch (dataType) {
    case "PERCENTAGE":
      return !inRange(raw, 0, 100);
    case "CONSTRAINT":
      return !inRange(raw, 0, 9);
    case "TASK_TYPE":
      return !inRange(raw, 0, 2);
    case "ACCRUE":
      return !inRange(raw, 1, 3);
    case "EARNED_VALUE_METHOD":
      return !inRange(raw, 0, 1);
    case "TIME_UNITS":
      return !isKnownDurationUnit(raw);
    default:
      return false;
  }
}

function isKnownDurationUnit(raw: number): boolean {
  if (raw === -1) return true;
  const low = raw & 0x1f;
  return (low >= 3 && low <= 12) || (low >= 19 && low <= 21);
}

/** Flag1 through Flag20 live in the metadata row, not in a mapped field. */
function populateMetadataFlags(extended: Extended, metadata: Uint8Array, version: number): void {
  const set = (index: number, word: number, mask: number): void => {
    extended[`flag${index}`] = { type: "flag", raw: (word & mask) !== 0 };
  };
  if (version === 14) {
    const word = u32(metadata, 35);
    if (word === undefined) return;
    for (let index = 1; index <= 20; index += 1) set(index, word, 0x40 << (index - 1));
    return;
  }
  for (const [start, offset] of [
    [1, 24],
    [11, 33],
  ] as const) {
    const word = u32(metadata, offset);
    if (word === undefined) continue;
    for (let delta = 0; delta < 10; delta += 1) set(start + delta, word, 0x02 << delta);
  }
}

/**
 * Selects the secondary-metadata row width (§8): the row count nearest the
 * primary row count, and among equally near widths the one whose rows fill
 * the payload exactly. Neighbouring widths can floor to the same row count
 * (19 × 93 bytes also reads as 19 rows of 92), so the count alone is
 * ambiguous. Without an exact fit the narrowest width wins; the remainder
 * size says nothing about which width is right.
 */
export function chooseSecondaryMeta(
  bytes: Uint8Array,
  expected: number,
): { width: number; meta: FixedMeta } | undefined {
  const payload = Math.max(bytes.length - 16, 0);
  let best: { width: number; meta: FixedMeta; distance: number; inexact: boolean } | undefined;
  for (let width = 92; width <= 96; width += 1) {
    const meta = FixedMeta.parse(bytes, width);
    if (meta instanceof Failure) continue;
    const distance = Math.abs(meta.rowCount - expected);
    const inexact = payload % width !== 0;
    if (
      !best ||
      distance < best.distance ||
      (distance === best.distance && !inexact && best.inexact)
    ) {
      best = { width, meta, distance, inexact };
    }
  }
  return best;
}

function required(container: Container, path: string): Uint8Array {
  const bytes = optionalStream(container, path);
  if (!bytes) throw malformed("mandatory task stream is absent", path);
  return bytes;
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
    entity: id === undefined ? undefined : { task: id },
    message,
  });
}
