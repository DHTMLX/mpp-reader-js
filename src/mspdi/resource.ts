// Resources: `Resources/Resource`, Rust `formats/mspdi/resource.rs`.

import { RESOURCE } from "../mpp/fieldmap.js";
import { accrual } from "../mpp/scalars.js";
import { compact, type Draft } from "../mpp/shared.js";
import type { Extended, Notes, Rate, Resource, ResourceKind } from "../types.js";
import type { MspdiCalendar } from "./calendar.js";
import { uid, type Ctx } from "./context.js";
import { children, Fields } from "./element.js";
import type { CustomFields } from "./extended.js";
import { HOURS, rateUnitIssue, readRateTables } from "./rate-table.js";
import * as scalars from "./scalars.js";
import { utf8 } from "./text.js";

const PATH = "Project/Resources/Resource";

type ResourceDraft = Draft<Resource> & { id: number; extended: Extended };

/**
 * Reads the resources and sets `resource` on the derived calendar each one
 * names first. A base calendar a resource names directly stays a base
 * calendar: it belongs to no resource, and it can still be
 * the project calendar.
 */
export function readResources(
  containers: Element[],
  calendars: MspdiCalendar[],
  custom: CustomFields,
  ctx: Ctx,
): Resource[] {
  const resources: Resource[] = [];
  const seen = new Set<number>();
  const index = new Map<number, MspdiCalendar>();
  for (const calendar of calendars) if (!index.has(calendar.id)) index.set(calendar.id, calendar);
  for (const node of containers.flatMap((container) => children(container, "Resource"))) {
    const id = uid(node, PATH, "resource", ctx);
    if (id === undefined) continue;
    const entity = { resource: id };
    const fields = Fields.collect(node, PATH, entity, ctx);
    const name = fields.string("Name");
    // Project's internal placeholder resource: unique ID zero, no name.
    if (id === 0 && name === undefined) continue;
    if (seen.has(id)) {
      ctx.duplicate(node, PATH, entity, "resource");
      continue;
    }
    seen.add(id);
    const resource = decode(id, name, fields, index, ctx);
    const tables = readRateTables(fields.nested("Rates"), entity, resource.kind, ctx);
    resource.rate_tables = tables.length === 0 ? undefined : tables;
    const values = fields.nested("ExtendedAttribute");
    resource.extended = fields.finish(ctx);
    custom.values(values, RESOURCE, PATH, entity, resource.extended, ctx);
    const calendar = resource.calendar === undefined ? undefined : index.get(resource.calendar);
    if (calendar && calendar.base !== undefined) calendar.resource ??= id;
    resources.push(compact<Resource>(resource));
  }
  return resources;
}

/** A resource with every key in declaration order, the order Rust serializes. */
function draft(id: number, name: string | undefined): ResourceDraft {
  return {
    id,
    display_id: undefined,
    name,
    initials: undefined,
    group: undefined,
    code: undefined,
    email: undefined,
    material_label: undefined,
    guid: undefined,
    kind: undefined,
    calendar: undefined,
    max_units: undefined,
    peak_units: undefined,
    standard_rate: undefined,
    overtime_rate: undefined,
    cost_per_use: undefined,
    rate_tables: undefined,
    accrue_at: undefined,
    available_from: undefined,
    available_to: undefined,
    work: undefined,
    actual_work: undefined,
    remaining_work: undefined,
    overtime_work: undefined,
    cost: undefined,
    actual_cost: undefined,
    remaining_cost: undefined,
    notes: undefined,
    extended: {},
  };
}

/** The base properties, read in Rust's order, which is their diagnostics' order. */
function decode(
  id: number,
  name: string | undefined,
  fields: Fields,
  calendars: ReadonlyMap<number, MspdiCalendar>,
  ctx: Ctx,
): ResourceDraft {
  fields.text("UID");
  const resource = draft(id, name);
  resource.display_id = fields.id("ID", ctx);
  resource.initials = fields.string("Initials");
  resource.group = fields.string("Group");
  resource.code = fields.string("Code");
  resource.email = fields.string("EmailAddress");
  resource.material_label = fields.string("MaterialLabel");
  resource.guid = fields.parse("GUID", ctx, scalars.guid);
  resource.kind = kind(fields, ctx);
  const calendar = fields.id("CalendarUID", ctx);
  resource.calendar = calendar === -1 ? undefined : calendar;
  if (resource.calendar !== undefined && !calendars.has(resource.calendar)) {
    fields.unknown(
      "CalendarUID",
      ctx,
      "resource CalendarUID names no calendar; the resource calendar is left absent",
    );
    fields.keep("CalendarUID");
    resource.calendar = undefined;
  }
  resource.max_units = fields.parse("MaxUnits", ctx, scalars.units);
  resource.peak_units = fields.parse("PeakUnits", ctx, scalars.units);
  resource.standard_rate = rate(fields, "StandardRate", "StandardRateFormat", resource.kind, ctx);
  resource.overtime_rate = rate(fields, "OvertimeRate", "OvertimeRateFormat", resource.kind, ctx);
  resource.cost_per_use = fields.parse("CostPerUse", ctx, scalars.cost);
  const accrueAt = fields.integer("AccrueAt", ctx);
  resource.accrue_at = accrueAt === undefined ? undefined : accrual(accrueAt);
  if (typeof resource.accrue_at === "object") {
    fields.unknown("AccrueAt", ctx, "unknown accrual retained as a raw code");
  }
  resource.available_from = fields.date("AvailableFrom", ctx);
  resource.available_to = fields.date("AvailableTo", ctx);
  resource.work = fields.parse("Work", ctx, scalars.work);
  resource.actual_work = fields.parse("ActualWork", ctx, scalars.work);
  resource.remaining_work = fields.parse("RemainingWork", ctx, scalars.work);
  resource.overtime_work = fields.parse("OvertimeWork", ctx, scalars.work);
  resource.cost = fields.parse("Cost", ctx, scalars.cost);
  resource.actual_cost = fields.parse("ActualCost", ctx, scalars.cost);
  resource.remaining_cost = fields.parse("RemainingCost", ctx, scalars.cost);
  const notesText = fields.text("Notes");
  resource.notes = notesText === undefined ? undefined : notes(notesText);
  return resource;
}

/**
 * `IsCostResource` 1 is a cost resource whatever `Type` says (Project
 * writes cost resources as `Type` 0); otherwise `Type` 0 is material, 1
 * work, 2 cost.
 */
function kind(fields: Fields, ctx: Ctx): ResourceKind | undefined {
  const cost = fields.boolean("IsCostResource", ctx);
  const raw = fields.integer("Type", ctx);
  if (cost === true) return "cost";
  switch (raw) {
    case undefined:
      return undefined;
    case 0:
      return "material";
    case 1:
      return "work";
    case 2:
      return "cost";
    default:
      fields.unknown("Type", ctx, "unknown resource type; the kind is left absent");
      fields.keep("Type");
      return undefined;
  }
}

/**
 * A rate and its format code. An unknown unit, or a flat rate on a work
 * resource, is reported as `unknown_value`, as for MPP.
 */
function rate(
  fields: Fields,
  name: string,
  format: string,
  resourceKind: ResourceKind | undefined,
  ctx: Ctx,
): Rate | undefined {
  const code = fields.code(format, ctx) ?? HOURS;
  const value = fields.parse(name, ctx, (text) => scalars.rate(text, code));
  const message = value && rateUnitIssue(value, resourceKind);
  if (message !== undefined) fields.unknown(name, ctx, message);
  return value;
}

/**
 * Plain-text notes; `raw` holds the same text as UTF-8, the source
 * representation for this format. Shared with tasks and assignments.
 */
export function notes(text: string): Notes {
  return { raw: utf8(text), text };
}
