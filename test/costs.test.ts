// Cost data of fixture 13 in both formats, `13_costs.mpp` and the XML Project
// saved with it, ported from Rust `costs.rs`. Node only.

import { describe, expect, it } from "vitest";
import { read, type Decoded } from "../src/index.js";
import { FIXTURE_NAMES } from "./helpers.js";
import { fixtureFile, XML_FIXTURE_NAMES } from "./xml.js";

const FILES = ["13_costs.mpp", "13_costs.xml"];
const decode = async (name: string): Promise<Decoded> => read(await fixtureFile(name));

describe.each(FILES)("%s", (file) => {
  it("decodes fixed costs and accruals", async () => {
    const set: Record<number, [number, string]> = {
      1: [100, "start"],
      9: [200, "prorated"],
      19: [300, "end"],
      20: [1_000, "start"],
      21: [500, "end"],
      22: [250, "prorated"],
    };
    const { tasks } = (await decode(file)).project;
    expect(tasks).toHaveLength(23);
    for (const task of tasks) {
      expect([task.fixed_cost?.amount, task.fixed_cost_accrual], `task ${task.id}`).toEqual(
        set[task.id] ?? [0, "prorated"],
      );
    }
  });

  it("names each assignment's rate table", async () => {
    // Table C is not stored on the resource: assignment 4 costs nothing.
    const tables: Record<number, string> = { 3: "b", 6: "b", 4: "c" };
    for (const item of (await decode(file)).project.assignments) {
      expect(item.rate_table, `assignment ${item.id}`).toBe(tables[item.id] ?? "a");
    }
  });

  it("leaves units per hour whatever the rate scale", async () => {
    // Assignments 8 and 10 are fixed quantities of a material, 1–7 and 17 work.
    const scales: Record<number, [string, number]> = {
      11: ["minutes", 2],
      12: ["hours", 2],
      9: ["days", 1],
      13: ["days", 0.25],
      14: ["weeks", 0.5],
      15: ["months", 0.5],
      16: ["years", 0.125],
    };
    const { assignments } = (await decode(file)).project;
    expect(assignments.filter((item) => item.rate_scale !== undefined)).toHaveLength(7);
    for (const item of assignments) {
      const expected = scales[item.id];
      expect(item.rate_scale, `assignment ${item.id}`).toBe(expected?.[0]);
      if (!expected) continue;
      expect(item.units!.percent / 100).toBe(expected[1]);
      // The tasks are 40 hours long.
      expect(item.work!.hours).toBe(expected[1] * 40);
    }
  });

  it("decodes rate tables as stored", async () => {
    const row = (from: string | undefined, standard: number, overtime: number, perUse = 0, unit = "hours", overtimeUnit = unit) => ({
      ...(from === undefined ? {} : { from }),
      standard_rate: { raw: standard, unit },
      overtime_rate: { raw: overtime, unit: overtimeUnit },
      cost_per_use: { raw: perUse * 100, amount: perUse },
    });
    const expected: Record<number, unknown> = {
      1: [{ id: "a", rates: [row(undefined, 50, 75), row("2027-01-06T00:00:00", 60, 90)] }],
      2: [{ id: "a", rates: [row(undefined, 40, 0), row("2026-06-01T00:00:00", 45, 0)] }],
      3: [
        { id: "a", rates: [row(undefined, 50, 0)] },
        {
          id: "b",
          rates: [row(undefined, 80, 120, 15), row("2027-01-07T00:00:00", 90, 135, 20, "days")],
        },
      ],
      // Table B only: no table A is made up from the base rate.
      4: [{ id: "b", rates: [row(undefined, 80, 0)] }],
      5: [
        {
          id: "a",
          rates: [
            row(undefined, 10, 0, 0, "flat", "hours"),
            row("2027-01-07T00:00:00", 12, 0, 0, "flat", "hours"),
          ],
        },
      ],
      6: undefined,
    };
    const { resources } = (await decode(file)).project;
    for (const [id, tables] of Object.entries(expected)) {
      const resource = resources.find((item) => item.id === Number(id))!;
      expect(resource.rate_tables, `resource ${id}`).toEqual(tables);
      expect("rate_tables" in resource).toBe(tables !== undefined);
    }
  });

  it("leaves no cost field in extended", async () => {
    const { tasks, resources, assignments } = (await decode(file)).project;
    const keys = new Set([...tasks, ...resources, ...assignments].flatMap((item) => Object.keys(item.extended)));
    for (const key of [
      "mpp14:0x0B400008",
      "mpp14:0x0B4000C8",
      "mpp14:0x0C40003D",
      "mpp14:0x0C40003E",
      "mpp14:0x0C40003F",
      "mpp14:0x0C400040",
      "mpp14:0x0C400041",
      "mpp14:0x0F400050",
      "mpp14:0x0F40010E",
      "mspdi:FixedCost",
      "mspdi:FixedCostAccrual",
      "mspdi:CostRateTable",
      "mspdi:RateScale",
      "mspdi:HasFixedRateUnits",
    ]) {
      expect(keys).not.toContain(key);
    }
  });

  it("does not report rates as opaque", async () => {
    const opaque = (await decode(file)).diagnostics.filter((item) => item.code === "opaque_content");
    expect(opaque.filter((item) => item.stream?.includes("Rates"))).toEqual([]);
  });
});

it("an out-of-date standard rate stays as stored", async () => {
  // Bob's rate rose from 40 to 45 on 2026-06-01. The `.mpp` still stores 40;
  // Project wrote the rate in force to its XML.
  const rates = await Promise.all(
    FILES.map(async (file) => (await decode(file)).project.resources.find((item) => item.id === 2)!.standard_rate!.raw),
  );
  expect(rates).toEqual([40, 45]);
});

const OTHERS = [
  ...FIXTURE_NAMES.map((name) => `${name}.mpp`),
  ...XML_FIXTURE_NAMES.map((name) => `${name}.xml`),
].filter((file) => !FILES.includes(file));

it.each(OTHERS)("%s has no rate tables", async (file) => {
  const { project, diagnostics } = await decode(file);
  for (const resource of project.resources) expect(resource).not.toHaveProperty("rate_tables");
  for (const assignment of project.assignments) {
    expect(assignment.rate_table).toBe("a");
    expect(assignment).not.toHaveProperty("rate_scale");
  }
  for (const { message } of diagnostics) expect(message).not.toMatch(/rate table|rate scale|accrual/);
});
