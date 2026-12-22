// Parity with the Rust reference for MS Project XML, in Node (xmldom shim)
// and in Chromium (its own DOMParser): the whole decoded result of every
// fixture under every option variant, as JSON text so key order counts. The
// document_metadata golden holds only `properties` and `diagnostics`.

import { describe, expect, it } from "vitest";
import { read, type ReadOptions } from "../src/index.js";
import { inBrowser, toJson, XML_FIXTURE_NAMES, xmlFixture, xmlGolden } from "./xml.js";

const VARIANTS: Record<string, ReadOptions> = {
  default: {},
  known_fields_only: { preserveUnknownFields: false },
  no_custom_flags: { includeCustomFlags: false },
  concise: { preserveUnknownFields: false, includeCustomFlags: false },
};

function compare(actual: unknown, expected: unknown): void {
  // Comparing parsed values first gives a readable diff on failure.
  expect(JSON.parse(toJson(actual))).toEqual(expected);
  expect(toJson(actual)).toBe(JSON.stringify(expected));
}

it.runIf(!inBrowser)("lists every XML fixture", async () => {
  const { readdir } = await import(/* @vite-ignore */ "node:fs/promises" as string);
  const files: string[] = await readdir(new URL("../fixtures/mpp14/", import.meta.url));
  const names = files.filter((file) => file.endsWith(".xml")).map((file) => file.slice(0, -4));
  expect(names.sort()).toEqual([...XML_FIXTURE_NAMES]);
});

describe.each(XML_FIXTURE_NAMES)("%s.xml", (name) => {
  const loaded = Promise.all([xmlFixture(name), xmlGolden(name)]);

  it.each(Object.keys(VARIANTS))("matches the reference output: %s", async (variant) => {
    const [bytes, golden] = await loaded;
    compare(read(bytes, VARIANTS[variant]), golden[variant]);
  });

  it("matches the reference output with document metadata", async () => {
    const [bytes, golden] = await loaded;
    const decoded = read(bytes, { documentMetadata: true });
    const expected = golden.document_metadata;
    compare(decoded.project.properties, expected.properties);
    compare(decoded.diagnostics, expected.diagnostics);
  });

  it("reads the same from the text as from the bytes", async () => {
    const [bytes] = await loaded;
    const text = new TextDecoder().decode(bytes);
    expect(toJson(read(text))).toBe(toJson(read(bytes)));
  });
});
