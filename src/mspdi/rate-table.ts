// Cost-rate tables: `Resources/Resource/Rates/Rate`, one element per row, Rust
// `formats/mspdi/rate_table.rs`.

import { rateTableId } from "../mpp/scalars.js";
import { compact } from "../mpp/shared.js";
import type { CostRate, CostRateTable, EntityRef, Rate, ResourceKind } from "../types.js";
import type { Ctx } from "./context.js";
import { children, childText, mspdiKey } from "./element.js";
import * as scalars from "./scalars.js";

const PATH = "Project/Resources/Resource/Rates/Rate";
/** What Project writes as the start of a first row, which has none. */
const NO_START = "1984-01-01T00:00:00";
/** Rate format code 2, hours: the unit of a rate with no format element. */
export const HOURS = 2;

/** What is wrong with a rate's unit, if anything. */
export function rateUnitIssue(rate: Rate, kind: ResourceKind | undefined): string | undefined {
  if (typeof rate.unit === "object") return "unknown rate unit retained as a raw code";
  return rate.unit === "flat" && kind === "work" ? "flat rate on a work resource" : undefined;
}

/**
 * Groups the rows by `RateTable`: tables A first, rows in document order,
 * which is the order Project prices by.
 */
export function readRateTables(
  containers: Element[],
  entity: EntityRef,
  kind: ResourceKind | undefined,
  ctx: Ctx,
): CostRateTable[] {
  const tables = new Map<number, CostRateTable>();
  for (const node of containers.flatMap((container) => children(container, "Rate"))) {
    const text = childText(node, "RateTable");
    const code = text === undefined ? undefined : scalars.integer(text);
    if (code === undefined) {
      ctx.skipped(node, PATH, entity, "rate has no readable RateTable");
      continue;
    }
    const row = new Row(node, entity, ctx);
    const table = tables.get(code);
    let from = row.value("RatesFrom", scalars.dateTime);
    if (!table && from === NO_START) from = undefined;
    const rate = compact<CostRate>({
      from,
      standard_rate: row.rate("StandardRate", "StandardRateFormat", kind),
      overtime_rate: row.rate("OvertimeRate", "OvertimeRateFormat", kind),
      cost_per_use: row.value("CostPerUse", scalars.cost),
    });
    if (table) {
      table.rates.push(rate);
      continue;
    }
    const id = rateTableId(code);
    if (typeof id === "object") {
      row.unknown("RateTable", "unknown cost rate table retained as a raw code");
    }
    tables.set(code, { id, rates: [rate] });
  }
  const isUnknown = (table: CostRateTable): number => (typeof table.id === "object" ? 1 : 0);
  return [...tables]
    .sort(([a, x], [b, y]) => isUnknown(x) - isUnknown(y) || a - b)
    .map(([, table]) => table);
}

/**
 * One `Rate` element. A row has no `extended`, so unlike an entity's values
 * one that cannot be read is dropped.
 */
class Row {
  constructor(
    private readonly node: Element,
    private readonly entity: EntityRef,
    private readonly ctx: Ctx,
  ) {}

  value<T>(name: string, parse: (text: string) => T | undefined): T | undefined {
    const text = childText(this.node, name);
    if (text === undefined) return undefined;
    const value = parse(text);
    if (value === undefined) this.unknown(name, `${name} value could not be read; it is dropped`);
    return value;
  }

  rate(name: string, format: string, kind: ResourceKind | undefined): Rate | undefined {
    const code = this.value(format, scalars.code) ?? HOURS;
    const rate = this.value(name, (text) => scalars.rate(text, code));
    const message = rate && rateUnitIssue(rate, kind);
    if (message !== undefined) this.unknown(name, message);
    return rate;
  }

  unknown(name: string, message: string): void {
    const node = children(this.node, name)[0] ?? this.node;
    this.ctx.report("warning", "unknown_value", node, PATH, this.entity, mspdiKey(name), message);
  }
}
