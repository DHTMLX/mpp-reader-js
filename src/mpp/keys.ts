// Field keys: a shared custom slot (`"text3"`) or a format-native identifier
// (`"mpp14:0x0B4000A4"`), `api.md` "Extended properties".

import type { FieldKey } from "../types.js";

const NATIVE_PREFIX = "mpp14:";

export function nativeKey(id: number): FieldKey {
  return `${NATIVE_PREFIX}0x${id.toString(16).toUpperCase().padStart(8, "0")}`;
}

export function isNativeKey(key: FieldKey): boolean {
  return key.startsWith(NATIVE_PREFIX);
}

// Longer prefixes first, so `OUTLINE_CODE1` is not read as another kind.
const SHARED_SLOTS: readonly (readonly [string, string])[] = [
  ["OUTLINE_CODE", "outline_code"],
  ["DURATION", "duration"],
  ["FINISH", "finish"],
  ["NUMBER", "number"],
  ["START", "start"],
  ["TEXT", "text"],
  ["COST", "cost"],
  ["DATE", "date"],
  ["FLAG", "flag"],
];

/** The shared custom slot a field name denotes, such as `TEXT3` → `text3`. */
export function sharedSlot(name: string): { key: FieldKey; flag: boolean } | undefined {
  for (const [prefix, kind] of SHARED_SLOTS) {
    if (!name.startsWith(prefix)) continue;
    const digits = name.slice(prefix.length);
    if (!/^\+?[0-9]+$/.test(digits)) continue;
    const index = Number(digits);
    if (index > 0 && index <= 0xffff) return { key: `${kind}${index}`, flag: kind === "flag" };
  }
  return undefined;
}
