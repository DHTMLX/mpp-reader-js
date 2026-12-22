// MSPDI cost data on inline documents: codes and values Project does not
// write. Ported from Rust `mspdi_costs.rs`. Runs in Node (xmldom shim) and in
// Chromium.

import { expect, it } from "vitest";
import { read, type Decoded } from "../src/index.js";
import { project } from "./xml.js";

const decode = (body: string): Decoded => read(project(body));
const summary = (decoded: Decoded) =>
  decoded.diagnostics.map((item) => [item.severity, item.code, item.field]);
const unknown = (name: string) => ["warning", "unknown_value", `mspdi:${name}`];

it("an unknown fixed cost accrual is retained and reported", () => {
  const decoded = decode(
    "<Tasks><Task><UID>1</UID><FixedCost>1250</FixedCost><FixedCostAccrual>4</FixedCostAccrual></Task>" +
      "<Task><UID>2</UID><FixedCost>NaN</FixedCost></Task></Tasks>",
  );
  const [first, second] = decoded.project.tasks;
  expect(first!.fixed_cost).toEqual({ raw: 1_250, amount: 12.5 });
  expect(first!.fixed_cost_accrual).toEqual({ unknown: 4 });
  expect(second).not.toHaveProperty("fixed_cost");
  expect(second).not.toHaveProperty("fixed_cost_accrual");
  expect(second!.extended["mspdi:FixedCost"]).toEqual({ type: "text", raw: "NaN" });
  expect(summary(decoded)).toEqual([unknown("FixedCostAccrual"), unknown("FixedCost")]);
});

const assignment = (fields: string): Decoded =>
  decode(
    "<Resources><Resource><UID>1</UID><Name>Sand</Name><Type>0</Type></Resource></Resources>" +
      "<Tasks><Task><UID>1</UID></Task></Tasks><Assignments><Assignment><UID>1</UID>" +
      `<TaskUID>1</TaskUID><ResourceUID>1</ResourceUID>${fields}</Assignment></Assignments>`,
  );

it("rate table and rate scale codes", () => {
  let decoded = assignment("<CostRateTable>4</CostRateTable><RateScale>7</RateScale>");
  let item = decoded.project.assignments[0]!;
  expect([item.rate_table, item.rate_scale, item.extended]).toEqual(["e", "years", {}]);
  expect(decoded.diagnostics).toEqual([]);

  decoded = assignment(
    "<CostRateTable>5</CostRateTable><HasFixedRateUnits>0</HasFixedRateUnits><RateScale>6</RateScale>",
  );
  item = decoded.project.assignments[0]!;
  expect(item.rate_table).toEqual({ unknown: 5 });
  expect(item).not.toHaveProperty("rate_scale");
  expect(item.extended).toEqual({ "mspdi:RateScale": { type: "text", raw: "6" } });
  expect(summary(decoded)).toEqual([unknown("CostRateTable"), unknown("RateScale")]);
});

it("a fixed quantity has no rate scale", () => {
  let decoded = assignment("<HasFixedRateUnits>1</HasFixedRateUnits><RateScale>0</RateScale>");
  let item = decoded.project.assignments[0]!;
  expect(item).not.toHaveProperty("rate_scale");
  expect(item.extended).toEqual({});
  expect(decoded.diagnostics).toEqual([]);

  // Project writes no such pair, and follows the scale when it reads one.
  decoded = assignment("<HasFixedRateUnits>1</HasFixedRateUnits><RateScale>3</RateScale>");
  item = decoded.project.assignments[0]!;
  expect([item.rate_scale, item.extended]).toEqual(["days", {}]);
  expect(summary(decoded)).toEqual([unknown("HasFixedRateUnits")]);
});

const rate = (table: string, from: string, standard: number): string =>
  `<Rate><RatesFrom>${from}</RatesFrom><RatesTo>2049-12-31T23:59:00</RatesTo>${table}` +
  `<StandardRate>${standard}</StandardRate><StandardRateFormat>2</StandardRateFormat></Rate>`;
const table = (code: number | string): string => `<RateTable>${code}</RateTable>`;
const resource = (...rates: string[]): Decoded =>
  decode(
    "<Resources><Resource><UID>1</UID><Name>Ann</Name><Type>1</Type>" +
      `<Rates>${rates.join("")}</Rates></Resource></Resources>`,
  );

const EPOCH = "1984-01-01T00:00:00";

it("rate rows keep document order and only the first has no start", () => {
  const decoded = resource(
    rate(table(1), EPOCH, 80),
    rate(table(0), EPOCH, 50),
    rate(table(0), "2027-01-06T00:00:00", 60),
    rate(table(0), EPOCH, 40),
    rate(table(4), "2027-02-01T00:00:00", 20),
  );
  const standard = (raw: number) => ({ standard_rate: { raw, unit: "hours" } });
  expect(decoded.project.resources[0]!.rate_tables).toEqual([
    {
      id: "a",
      rates: [
        standard(50),
        { from: "2027-01-06T00:00:00", ...standard(60) },
        { from: EPOCH, ...standard(40) },
      ],
    },
    { id: "b", rates: [standard(80)] },
    { id: "e", rates: [{ from: "2027-02-01T00:00:00", ...standard(20) }] },
  ]);
  expect(decoded.diagnostics).toEqual([]);
});

it("a rate without a readable table is skipped", () => {
  const decoded = resource(
    rate("", EPOCH, 80),
    rate(table("x"), EPOCH, 70),
    rate(table(7), EPOCH, 60),
    rate(table(0), "soon", 50),
  );
  const tables = decoded.project.resources[0]!.rate_tables!;
  expect(tables.map((item) => item.id)).toEqual(["a", { unknown: 7 }]);
  expect(tables[0]!.rates[0]).not.toHaveProperty("from");
  expect(summary(decoded)).toEqual([
    ["warning", "record_skipped", undefined],
    unknown("RateTable"),
    unknown("RatesFrom"),
  ]);
  expect(decoded.diagnostics[0]!.occurrences).toBe(2);
});
