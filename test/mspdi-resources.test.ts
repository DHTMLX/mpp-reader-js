// MSPDI resources and assignments on inline documents, ported from Rust
// `mspdi_resources.rs`. Runs in Node (xmldom shim) and in Chromium.

import { expect, it } from "vitest";
import { read, type Decoded } from "../src/index.js";
import { project, xmlFixture } from "./xml.js";

const decode = (body: string): Decoded => read(project(body));

const CALENDARS =
  "<Calendars><Calendar><UID>1</UID><Name>Standard</Name>" +
  "<BaseCalendarUID>-1</BaseCalendarUID></Calendar><Calendar><UID>2</UID>" +
  "<BaseCalendarUID>1</BaseCalendarUID></Calendar></Calendars>";

const resources = (items: string[]): string =>
  `${CALENDARS}<Resources>${items.map((item) => `<Resource>${item}</Resource>`).join("")}</Resources>`;

it("the placeholder resource is dropped silently", () => {
  const decoded = decode(
    resources(["<UID>0</UID><Type>1</Type><CalendarUID>-1</CalendarUID>", "<UID>1</UID><Name>Alice</Name>"]),
  );
  expect(decoded.project.resources.map((item) => item.id)).toEqual([1]);
  expect(decoded.diagnostics).toEqual([]);
});

it("kind comes from IsCostResource before Type", () => {
  const decoded = decode(
    resources([
      "<UID>1</UID><Name>W</Name><Type>1</Type><IsCostResource>0</IsCostResource>",
      "<UID>2</UID><Name>M</Name><Type>0</Type><IsCostResource>0</IsCostResource>",
      "<UID>3</UID><Name>C</Name><Type>0</Type><IsCostResource>1</IsCostResource>",
    ]),
  );
  expect(decoded.project.resources.map((item) => item.kind)).toEqual(["work", "material", "cost"]);
});

it("a CalendarUID that names no calendar is absent", () => {
  const decoded = decode(
    resources([
      "<UID>1</UID><Name>A</Name><CalendarUID>9</CalendarUID>",
      "<UID>2</UID><Name>B</Name><CalendarUID>2</CalendarUID>",
      "<UID>3</UID><Name>C</Name><CalendarUID>2</CalendarUID>",
    ]),
  );
  const items = decoded.project.resources;
  expect(items[0]!.calendar).toBeUndefined();
  expect(items[0]!.extended["mspdi:CalendarUID"]).toEqual({ type: "text", raw: "9" });
  const diagnostic = decoded.diagnostics[0]!;
  expect([diagnostic.severity, diagnostic.code]).toEqual(["warning", "unknown_value"]);
  expect(diagnostic.entity).toEqual({ resource: 1 });
  expect(items[1]!.calendar).toBe(2);
  expect(decoded.project.calendars.find((item) => item.id === 2)!.resource).toBe(2);
});

it("rates, units and costs use domain scales", () => {
  const decoded = decode(
    resources([
      "<UID>1</UID><Name>Bob</Name><Type>1</Type><MaxUnits>0.50</MaxUnits>" +
        "<StandardRate>40</StandardRate><StandardRateFormat>3</StandardRateFormat>" +
        "<CostPerUse>1250</CostPerUse><AccrueAt>3</AccrueAt><Work>PT92H0M0S</Work>" +
        "<Cost>368000</Cost><Notes>Part time</Notes>",
      "<UID>2</UID><Name>Cement</Name><Type>0</Type><StandardRate>3</StandardRate>" +
        "<StandardRateFormat>8</StandardRateFormat>",
    ]),
  );
  const bob = decoded.project.resources[0]!;
  expect(bob.max_units).toMatchObject({ percent: 50 });
  expect(bob.standard_rate).toEqual({ raw: 40, unit: "days" });
  expect(bob.cost_per_use).toMatchObject({ amount: 12.5 });
  expect(bob.work).toMatchObject({ hours: 92 });
  expect(bob.cost).toMatchObject({ amount: 3_680 });
  expect(bob.notes).toEqual({ raw: new TextEncoder().encode("Part time"), text: "Part time" });
  expect(decoded.project.resources[1]!.standard_rate!.unit).toBe("flat");
  expect(decoded.diagnostics).toEqual([]);
});

const withAssignments = (assignments: string[]): string =>
  resources(["<UID>1</UID><Name>A</Name><Type>1</Type>"]) +
  "<Tasks><Task><UID>1</UID></Task><Task><UID>2</UID></Task></Tasks>" +
  `<Assignments>${assignments.map((item) => `<Assignment>${item}</Assignment>`).join("")}</Assignments>`;

it("assignment rules apply in order", () => {
  const decoded = decode(
    withAssignments([
      "<UID>1</UID><TaskUID>1</TaskUID><ResourceUID>-65535</ResourceUID>",
      "<UID>2</UID><TaskUID>1</TaskUID><ResourceUID>1</ResourceUID><Units>0.25</Units>" +
        "<Work>PT10H0M0S</Work><ActualWork>PT1H40M0S</ActualWork><Delay>9600</Delay>" +
        "<LevelingDelay>0</LevelingDelay><LevelingDelayFormat>7</LevelingDelayFormat>" +
        "<Notes>Check in daily</Notes>",
      "<UID>2</UID><TaskUID>2</TaskUID><ResourceUID>1</ResourceUID>",
      "<UID>3</UID><TaskUID>9</TaskUID><ResourceUID>1</ResourceUID>",
      "<UID>4</UID><TaskUID>2</TaskUID><ResourceUID>9</ResourceUID>",
      "<UID>5</UID><TaskUID>1</TaskUID><ResourceUID>1</ResourceUID>",
      "<UID>6</UID><TaskUID>2</TaskUID><ResourceUID>1</ResourceUID>",
    ]),
  );
  expect(decoded.project.assignments.map((item) => item.id)).toEqual([2, 6]);
  expect(decoded.diagnostics.map((item) => [item.code, item.entity])).toEqual([
    ["duplicate_key", { assignment: 2 }],
    ["record_skipped", { assignment: 3 }],
    ["record_skipped", { assignment: 4 }],
    ["record_skipped", { assignment: 5 }],
  ]);
  const kept = decoded.project.assignments[0]!;
  expect(kept.units).toMatchObject({ percent: 25 });
  expect(kept.work).toMatchObject({ hours: 10 });
  expect(kept.actual_work).toMatchObject({ raw: 100_000 });
  expect([kept.delay!.raw, kept.delay!.unit]).toEqual([9_600, "days"]);
  expect(kept.leveling_delay!.unit).toBe("days");
  expect(kept.notes?.text).toBe("Check in daily");
});

it("null-resource assignments of fixture 01 read without diagnostics", async () => {
  const decoded = read(await xmlFixture("01_manual_basic"));
  expect(decoded.project.assignments).toEqual([]);
  expect(decoded.diagnostics.every((item) => !(item.stream ?? "").includes("Assignment"))).toBe(true);
});
