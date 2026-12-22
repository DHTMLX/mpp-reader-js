// Cross-format parity, ported from Rust `cross_format.rs`: `read(NN.mpp)`
// against `read(NN.xml)`, the XML saved by Project from the same file.
//
// Both sides are serialized to JSON and compared entity by entity, matched by
// UID. Every property is compared exactly (numbers within a relative 1e-9),
// except where a rule of the Rust parity table says otherwise; each rule
// below names its table row. Node only: the whole XML
// goldens already cover Chromium.

import { expect, it } from "vitest";
import { read } from "../src/index.js";
import { fixtureFile, toJson, XML_FIXTURE_NAMES } from "./xml.js";

type Json = any;

async function decode(file: string): Promise<Json> {
  // Row "source, diagnostics": not compared.
  return JSON.parse(toJson(read(await fixtureFile(file)).project));
}

/** MPP-only tasks that stand for another project's task (row "external-task placeholders"). */
function placeholders(name: string): number[] {
  switch (name) {
    case "08_advanced_compatibility":
      return [35];
    case "08_external_dependency_source":
      return [5];
    default:
      return [];
  }
}

/** Row "cost resource work, cost, max_units, rates" (MPP-side suspect). */
const COST_RESOURCE_SUSPECTS = [
  "work",
  "actual_work",
  "remaining_work",
  "cost",
  "remaining_cost",
  "cost_per_use",
  "max_units",
  "standard_rate",
  "overtime_rate",
];

/**
 * Rules that apply to every entity: rows "guid", "notes", "`extended`
 * except `Shared`", and "`Shared` flags".
 */
function common(entity: Json): void {
  remove(entity, "guid");
  remove(entity, "notes");
  stripExtended(entity);
}

function stripExtended(entity: Json): void {
  const extended = entity?.extended;
  if (extended === null || typeof extended !== "object" || Array.isArray(extended)) return;
  for (const [key, value] of Object.entries<Json>(extended)) {
    const unsharedKey = key.includes(":");
    const falseFlag = key.startsWith("flag") && value?.type === "flag" && value?.raw === false;
    if (unsharedKey || falseFlag) delete extended[key];
  }
}

function bothOrNeither(mpp: Json, xml: Json, key: string): void {
  if (mpp[key] === undefined || xml[key] === undefined) {
    remove(mpp, key);
    remove(xml, key);
  }
}

function remove(entity: Json, key: string): void {
  if (entity !== null && typeof entity === "object" && !Array.isArray(entity)) delete entity[key];
}

const entities = (project: Json, key: string): Json[] => (Array.isArray(project[key]) ? project[key] : []);

/** Entities keyed and ordered by ID, as Rust's `BTreeMap`. */
function byId(items: Json[]): Map<number, Json> {
  const map = new Map<number, Json>();
  for (const item of [...items].sort((a, b) => a.id - b.id)) map.set(item.id, item);
  return map;
}

class Parity {
  readonly differences: string[] = [];

  static async run(name: string): Promise<string[]> {
    const [mpp, xml] = await Promise.all([decode(`${name}.mpp`), decode(`${name}.xml`)]);
    const parity = new Parity();
    parity.properties(mpp, xml);
    const excluded = placeholders(name);
    parity.tasks(mpp, xml, excluded);
    parity.relations(mpp, xml, excluded);
    parity.calendars(mpp, xml);
    parity.resources(name, mpp, xml);
    parity.assignments(mpp, xml);
    return parity.differences;
  }

  properties(mppProject: Json, xmlProject: Json): void {
    const mpp = mppProject.properties;
    const xml = xmlProject.properties;
    for (const side of [mpp, xml]) common(side);
    // Row "title": compared when both are set.
    bothOrNeither(mpp, xml, "title");
    this.compare("properties", mpp, xml);
  }

  tasks(mpp: Json, xml: Json, excluded: number[]): void {
    let mppTasks = entities(mpp, "tasks");
    const xmlTasks = entities(xml, "tasks");
    // Row "external-task placeholders": the tasks after a placeholder have
    // their display ID shifted by one per placeholder.
    const shifts = mppTasks
      .filter((task) => excluded.includes(task.id))
      .map((task) => task.display_id)
      .filter((display): display is number => typeof display === "number");
    mppTasks = mppTasks.filter((task) => !excluded.includes(task.id));
    for (const task of mppTasks) {
      if (typeof task.display_id === "number") {
        task.display_id -= shifts.filter((at) => at < task.display_id).length;
      }
    }
    const order = (tasks: Json[]): string => JSON.stringify(tasks.map((task) => task.id));
    if (order(mppTasks) !== order(xmlTasks)) {
      this.differences.push(`task order: mpp ${order(mppTasks)}, xml ${order(xmlTasks)}`);
    }
    const mppById = byId(mppTasks);
    const xmlById = byId(xmlTasks);
    for (const [uid, mppTask] of mppById) {
      const xmlTask = xmlById.get(uid);
      if (xmlTask === undefined) continue;
      for (const side of [mppTask, xmlTask]) {
        common(side);
        // Row "Task::open": not in MSPDI.
        remove(side, "open");
      }
      if (uid === 0) {
        // Rows "name of task UID 0" and "Task::wbs".
        bothOrNeither(mppTask, xmlTask, "name");
        remove(mppTask, "wbs");
        remove(xmlTask, "wbs");
      } else if (mppTask.wbs === undefined) {
        // Row "Task::wbs": compared when MPP has a value.
        remove(xmlTask, "wbs");
      }
    }
    this.compareMaps("task", mppById, xmlById);
  }

  relations(mpp: Json, xml: Json, excluded: number[]): void {
    // Row "relations": a set keyed by `(from, to)`; `id` and order are not
    // compared.
    const keyed = (project: Json): Map<string, Json> => {
      const map = new Map<string, Json>();
      const items = entities(project, "relations")
        .filter((relation) => !excluded.includes(relation.from ?? 0) && !excluded.includes(relation.to ?? 0))
        .map((relation): [string, Json] => {
          const key = `${relation.from}->${relation.to}`;
          remove(relation, "id");
          stripExtended(relation);
          return [key, relation];
        })
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      for (const [key, relation] of items) map.set(key, relation);
      return map;
    };
    this.compareMaps("relation", keyed(mpp), keyed(xml));
  }

  calendars(mpp: Json, xml: Json): void {
    // Row "calendar set": the calendar of placeholder resource 0.
    const mppCalendars = entities(mpp, "calendars").filter((calendar) => calendar.resource !== 0);
    const mppById = byId(mppCalendars);
    const xmlById = byId(entities(xml, "calendars"));
    for (const calendars of [mppById, xmlById]) {
      for (const calendar of calendars.values()) {
        common(calendar);
        // Row "resource calendar name".
        if (calendar.resource !== undefined) remove(calendar, "name");
        if (calendar.base === undefined) {
          // Row "base calendar inherited".
          for (const day of Array.isArray(calendar.week) ? calendar.week : []) remove(day, "inherited");
        }
      }
    }
    this.compareMaps("calendar", mppById, xmlById);
  }

  resources(name: string, mpp: Json, xml: Json): void {
    const mppById = byId(entities(mpp, "resources"));
    const xmlById = byId(entities(xml, "resources"));
    for (const [uid, mppResource] of mppById) {
      const xmlResource = xmlById.get(uid);
      if (xmlResource === undefined) continue;
      for (const side of [mppResource, xmlResource]) {
        common(side);
        // Rows "available_from / available_to" and "peak_units".
        for (const key of ["available_from", "available_to", "peak_units"]) remove(side, key);
      }
      if (name === "13_costs") {
        // Bob's base rate is out of date: the `.mpp` stores the rate before
        // the last change of table A, Project's XML has the rate in force on
        // the day it was saved.
        if (uid === 2) {
          remove(mppResource, "standard_rate");
          remove(xmlResource, "standard_rate");
        }
        // The `.mpp` stores 0: Project's save of an imported file does not
        // write the roll-up, its XML does.
        for (const key of ["cost", "remaining_cost"]) {
          if (mppResource[key]?.raw === 0) {
            remove(mppResource, key);
            remove(xmlResource, key);
          }
        }
      }
      if (mppResource.kind === "material") {
        // Row "material resource max_units, overtime_rate".
        bothOrNeither(mppResource, xmlResource, "max_units");
        bothOrNeither(mppResource, xmlResource, "overtime_rate");
      } else if (mppResource.kind === "cost") {
        // Row "cost resource work, cost, max_units, rates".
        for (const key of COST_RESOURCE_SUSPECTS) {
          remove(mppResource, key);
          remove(xmlResource, key);
        }
      }
    }
    this.compareMaps("resource", mppById, xmlById);
  }

  assignments(mpp: Json, xml: Json): void {
    const costResources = entities(mpp, "resources")
      .filter((resource) => resource.kind === "cost")
      .map((resource) => resource.id);
    const mppById = byId(entities(mpp, "assignments"));
    const xmlById = byId(entities(xml, "assignments"));
    for (const [uid, mppAssignment] of mppById) {
      const xmlAssignment = xmlById.get(uid);
      if (xmlAssignment === undefined) continue;
      for (const side of [mppAssignment, xmlAssignment]) common(side);
      // Row "Assignment::overtime_work": MPP absent ≡ zero.
      if (mppAssignment.overtime_work === undefined && xmlAssignment.overtime_work?.raw === 0) {
        remove(xmlAssignment, "overtime_work");
      }
      if (costResources.includes(mppAssignment.resource ?? 0)) {
        // Rows "cost-resource assignment units, delay" and "cost-resource
        // assignment leveling_delay".
        bothOrNeither(mppAssignment, xmlAssignment, "units");
        bothOrNeither(mppAssignment, xmlAssignment, "delay");
        remove(mppAssignment, "leveling_delay");
        remove(xmlAssignment, "leveling_delay");
      }
    }
    this.compareMaps("assignment", mppById, xmlById);
  }

  compareMaps<K>(label: string, mpp: Map<K, Json>, xml: Map<K, Json>): void {
    for (const key of mpp.keys()) if (!xml.has(key)) this.differences.push(`${label} ${key}: only in mpp`);
    for (const key of xml.keys()) if (!mpp.has(key)) this.differences.push(`${label} ${key}: only in xml`);
    for (const [key, value] of mpp) {
      if (xml.has(key)) this.compare(`${label} ${key}`, value, xml.get(key));
    }
  }

  compare(path: string, mpp: Json, xml: Json): void {
    const isObject = (value: Json): boolean => value !== null && typeof value === "object" && !Array.isArray(value);
    if (isObject(mpp) && isObject(xml)) {
      const keys = [...new Set([...Object.keys(mpp), ...Object.keys(xml)])].sort();
      for (const key of keys) {
        const inner = `${path}.${key}`;
        if (key in mpp && key in xml) {
          this.compare(inner, mpp[key], xml[key]);
        } else {
          this.differences.push(`${inner}: mpp ${JSON.stringify(mpp[key])}, xml ${JSON.stringify(xml[key])}`);
        }
      }
    } else if (Array.isArray(mpp) && Array.isArray(xml) && mpp.length === xml.length) {
      mpp.forEach((item, index) => this.compare(`${path}[${index}]`, item, xml[index]));
    } else if (typeof mpp === "number" && typeof xml === "number") {
      // Row "binary64 values": within a relative 1e-9. JSON in JavaScript has
      // no integer/float split; the fixtures' integers are far below 1e9.
      if (Math.abs(mpp - xml) > 1e-9 * Math.max(Math.abs(mpp), Math.abs(xml))) {
        this.differences.push(`${path}: mpp ${mpp}, xml ${xml}`);
      }
    } else if (JSON.stringify(mpp) !== JSON.stringify(xml)) {
      this.differences.push(`${path}: mpp ${JSON.stringify(mpp)}, xml ${JSON.stringify(xml)}`);
    }
  }
}

it.each(XML_FIXTURE_NAMES)("%s: the MPP and XML reads agree", async (name) => {
  const differences = await Parity.run(name);
  expect(differences, `${name}: ${differences.length} differences\n${differences.join("\n")}`).toEqual([]);
});
