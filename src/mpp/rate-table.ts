// Cost-rate table payloads (§9.1).

import type { CostRate, CostRateTableId, Rate } from "../types.js";
import * as scalars from "./scalars.js";
import { compact } from "./shared.js";

const HEADER_WIDTH = 16;
const ROW_WIDTH = 44;

/** The resource fields holding the tables, A first. */
export const RATE_TABLE_FIELDS: readonly (readonly [string, CostRateTableId])[] = [
  ["COST_RATE_A", "a"],
  ["COST_RATE_B", "b"],
  ["COST_RATE_C", "c"],
  ["COST_RATE_D", "d"],
  ["COST_RATE_E", "e"],
];

/**
 * The declared rows of a table; `undefined` when it declares none or more than
 * the payload holds. Bytes after them are stale, not damage: Project 2010 and
 * 2013 leave some.
 *
 * Every row stores all three prices; one is absent only when it is not finite.
 *
 * A row stores only its end, and the next row starts there. The last row's end
 * is a far-future date that says nothing, so it is not read.
 */
export function rates(payload: Uint8Array): CostRate[] | undefined {
  const count = scalars.u16(payload);
  if (!count || HEADER_WIDTH + ROW_WIDTH * count > payload.length) return undefined;
  const rows: CostRate[] = [];
  let from: string | undefined;
  for (let index = 0; index < count; index += 1) {
    const at = HEADER_WIDTH + index * ROW_WIDTH;
    rows.push(
      compact<CostRate>({
        from,
        standard_rate: rate(payload, at),
        overtime_rate: rate(payload, at + 16),
        cost_per_use: scalars.cost(payload, at + 32),
      }),
    );
    from = scalars.absoluteTimestamp(payload, at + 40);
  }
  return rows;
}

function rate(bytes: Uint8Array, at: number): Rate | undefined {
  return scalars.rate(bytes, scalars.rateUnit(scalars.i16(bytes, at + 8)!), at);
}
