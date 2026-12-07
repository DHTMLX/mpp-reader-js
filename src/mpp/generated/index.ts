import {
  ASSIGNMENT_ROWS,
  DATA_TYPES,
  PROPERTY_KEYS,
  RESOURCE_ROWS,
  TASK_ROWS,
  VARIABLE_SUBSTITUTIONS,
  type FieldRow,
} from "./appendices.js";

export { PROPERTY_KEYS, VARIABLE_SUBSTITUTIONS };

/** One Appendix D fallback descriptor. */
export interface GeneratedField {
  name: string;
  dataType: string;
  unitsField: string | undefined;
  id: number;
  /** The fixed block (0 primary, 1 secondary), or -1 for a variable payload. */
  block: number;
  /** The byte offset in the fixed block, or the variable payload key. */
  at: number;
}

/** A descriptor registry in appendix order, with first-match lookup by ID. */
export interface FieldRegistry {
  fields: readonly GeneratedField[];
  byId: ReadonlyMap<number, GeneratedField>;
}

function registry(rows: readonly FieldRow[]): () => FieldRegistry {
  let cached: FieldRegistry | undefined;
  return () => {
    if (!cached) {
      const fields = rows.map(([name, type, id, kind, at, unitsField]) => ({
        name,
        dataType: DATA_TYPES[type]!,
        unitsField,
        id,
        block: kind === 2 ? -1 : kind,
        at,
      }));
      const byId = new Map<number, GeneratedField>();
      for (const field of fields) {
        if (!byId.has(field.id)) byId.set(field.id, field);
      }
      cached = { fields, byId };
    }
    return cached;
  };
}

// Expanded on first use: the tables are large and a caller may never read.
export const taskFields = registry(TASK_ROWS);
export const resourceFields = registry(RESOURCE_ROWS);
export const assignmentFields = registry(ASSIGNMENT_ROWS);

/** The decimal `Props` key of a named property (Appendix A). */
export function propertyKey(name: string): number {
  const key = PROPERTY_KEYS[name];
  if (key === undefined) throw new Error(`unknown generated property key ${name}`);
  return key;
}

const KNOWN_PROPERTY_KEYS = new Set(Object.values(PROPERTY_KEYS));

export function isKnownPropertyKey(key: number): boolean {
  return KNOWN_PROPERTY_KEYS.has(key);
}
