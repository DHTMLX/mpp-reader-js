// Fixtures saved by Project 2016, decoded through the public API: relation
// lags at their 2013+ placement, the collapsed-summary bit found through the
// field map, and a new file's base calendar (§7, §8.3, §10).

import { describe, expect, it } from "vitest";
import { read, type Decoded } from "../src/index.js";
import { fixture } from "./helpers.js";

/** Messages of the diagnostics above `info`, without unmapped-field reports. */
const warnings = (decoded: Decoded): string[] =>
  decoded.diagnostics
    .filter((item) => item.severity !== "info" && item.code !== "unknown_field")
    .map((item) => item.message);

describe("Project 2016 fixtures", () => {
  it("keeps the links' type and lag", () => {
    // Fixture 02's schedule, saved by Project 2016: the lag int is at +14
    // and its units at +18.
    const decoded = read(fixture("11_links_project16"));
    const source = read(fixture("02_auto_basic"));
    const links = ({ project }: Decoded) =>
      project.relations.map((item) => [
        item.id,
        item.from,
        item.to,
        item.type,
        item.lag.raw,
        item.lag.unit,
      ]);
    expect(links(decoded)).toEqual(links(source));
    expect(decoded.project.relations).toHaveLength(15);
    expect(decoded.project.relations.some((item) => item.lag.raw === -4_800)).toBe(true);
    expect(warnings(decoded)).toEqual([]);
  });

  it("reads the collapsed summary and the project calendar", () => {
    // "Closed phase" (1) shows collapsed in Project and "Open phase" (4)
    // expanded. The collapsed flag is not where a Project 2010 field map
    // puts it.
    const decoded = read(fixture("12_collapsed_project16"));
    const task = (id: number) => decoded.project.tasks.find((item) => item.id === id)!;
    expect([task(1).summary, task(1).open]).toEqual([true, undefined]);
    expect("open" in task(1)).toBe(false);
    expect([task(4).summary, task(4).open]).toEqual([true, true]);

    // A new file stores zeros, not -1, for the base calendar's base and
    // resource; it is still the project calendar, owned by no resource.
    const standard = decoded.project.calendars[0]!;
    expect(standard.name).toBe("Standard");
    expect(standard).not.toHaveProperty("base");
    expect(standard).not.toHaveProperty("resource");
    expect(decoded.project.properties.calendar).toBe(standard.id);
    expect(warnings(decoded)).toEqual([]);
  });
});
