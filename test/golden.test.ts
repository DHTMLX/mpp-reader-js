// Parity with the Rust reference: for every fixture and option combination
// the decoded structure must serialize to exactly what the Rust CLI printed,
// key order included. `pnpm goldens` regenerates the expectations.

import { describe, expect, it } from "vitest";
import { read, type ReadOptions } from "../src/index.js";
import { FIXTURE_NAMES, fixture, golden, toJson } from "./helpers.js";

const VARIANTS: Record<string, ReadOptions> = {
  default: {},
  known_fields_only: { preserveUnknownFields: false },
  no_custom_flags: { includeCustomFlags: false },
  concise: { preserveUnknownFields: false, includeCustomFlags: false },
};

describe.each(FIXTURE_NAMES)("%s", (name) => {
  const bytes = fixture(name);
  const expected = golden(name);

  it.each(Object.keys(VARIANTS))("matches the reference output: %s", (variant) => {
    const decoded = read(bytes, VARIANTS[variant]);
    // Comparing parsed values first gives a readable diff on failure.
    expect(JSON.parse(toJson(decoded))).toEqual(expected[variant]);
    expect(toJson(decoded)).toBe(JSON.stringify(expected[variant]));
  });

  it("matches the reference output with document metadata", () => {
    // The golden keeps only the parts that differ from `default`; each is
    // compared as text too, so key order is checked as for the other variants.
    const decoded = read(bytes, { documentMetadata: true });
    const { properties, diagnostics } = expected.document_metadata;
    expect(JSON.parse(toJson(decoded.project.properties))).toEqual(properties);
    expect(toJson(decoded.project.properties)).toBe(JSON.stringify(properties));
    expect(JSON.parse(toJson(decoded.diagnostics))).toEqual(diagnostics);
    expect(toJson(decoded.diagnostics)).toBe(JSON.stringify(diagnostics));
  });
});
