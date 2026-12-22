// The three entry points: the same surface, each reading
// its own format as the combined entry does, and the other format as Rust's
// per-format reader does. Runs in Node and in Chromium.

import { beforeAll, describe, expect, it } from "vitest";
import * as combined from "../src/index.js";
import * as mppEntry from "../src/mpp.js";
import * as mspdiEntry from "../src/mspdi.js";
import { bytesOf, fixtureFile, project } from "./xml.js";

type Entry = typeof combined;

const ENTRIES: readonly (readonly [string, Entry])[] = [
  ["mpp-reader-js", combined],
  ["mpp-reader-js/mpp", mppEntry],
  ["mpp-reader-js/mspdi", mspdiEntry],
];

const NOT_A_CONTAINER = "input is neither a Compound File Binary container nor an XML document";

let mppBytes: Uint8Array;
let xmlBytes: Uint8Array;
let xmlText: string;

beforeAll(async () => {
  mppBytes = await fixtureFile("01_manual_basic.mpp");
  xmlBytes = await fixtureFile("01_manual_basic.xml");
  xmlText = new TextDecoder().decode(xmlBytes);
});

/** The `ReadError` an action throws, or a failure. */
function readError(action: () => unknown): combined.ReadError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(combined.ReadError);
    return error as combined.ReadError;
  }
  throw new Error("expected a ReadError");
}

describe("surface", () => {
  it.each(ENTRIES)("%s exports ReadError, detect and read at runtime", (_, entry) => {
    expect(Object.keys(entry).sort()).toEqual(["ReadError", "detect", "read"]);
  });

  it("shares one ReadError class, so instanceof works across entries", () => {
    expect(mppEntry.ReadError).toBe(combined.ReadError);
    expect(mspdiEntry.ReadError).toBe(combined.ReadError);
    expect(readError(() => mppEntry.read(xmlBytes))).toBeInstanceOf(mspdiEntry.ReadError);
    expect(readError(() => mspdiEntry.read(mppBytes))).toBeInstanceOf(mppEntry.ReadError);
  });
});

describe("own format", () => {
  it("/mpp reads .mpp as the combined entry does", () => {
    expect(mppEntry.detect(mppBytes)).toBe("mpp14");
    expect(mppEntry.read(mppBytes)).toEqual(combined.read(mppBytes));
    expect(mppEntry.read(mppBytes.slice().buffer)).toEqual(combined.read(mppBytes));
    const options = { preserveUnknownFields: false, includeCustomFlags: false, documentMetadata: true };
    expect(mppEntry.read(mppBytes, options)).toEqual(combined.read(mppBytes, options));
  });

  it("/mspdi reads XML bytes and text as the combined entry does", () => {
    const expected = combined.read(xmlBytes);
    expect(expected.source.format).toBe("mspdi");
    expect(mspdiEntry.detect(xmlBytes)).toBe("mspdi");
    expect(mspdiEntry.detect(xmlText)).toBe("mspdi");
    expect(mspdiEntry.read(xmlBytes)).toEqual(expected);
    expect(mspdiEntry.read(xmlBytes.slice().buffer)).toEqual(expected);
    expect(mspdiEntry.read(xmlText)).toEqual(combined.read(xmlText));
    const options = { preserveUnknownFields: false, includeCustomFlags: false };
    expect(mspdiEntry.read(xmlBytes, options)).toEqual(combined.read(xmlBytes, options));
  });
});

describe("the Contract table", () => {
  it(".mpp bytes: /mspdi gives unsupported_format with no identity", () => {
    expect(combined.detect(mppBytes)).toBe("mpp14");
    expect(mspdiEntry.detect(mppBytes)).toBeUndefined();
    const error = readError(() => mspdiEntry.read(mppBytes));
    expect(error.code).toBe("unsupported_format");
    expect(error.identity).toBeUndefined();
  });

  it("MSPDI bytes or string: /mpp gives not_a_container with Rust's message", () => {
    for (const input of [xmlBytes, xmlText]) {
      expect(combined.detect(input)).toBe("mspdi");
      expect(mppEntry.detect(input)).toBeUndefined();
      const error = readError(() => mppEntry.read(input));
      expect(error.code).toBe("not_a_container");
      expect(error.message).toBe(NOT_A_CONTAINER);
    }
  });

  it("other XML: unsupported_format, except /mpp gives not_a_container", () => {
    for (const input of ["<root/>", bytesOf("<root/>")]) {
      for (const entry of [combined, mppEntry, mspdiEntry]) expect(entry.detect(input)).toBeUndefined();
      expect(readError(() => combined.read(input)).code).toBe("unsupported_format");
      expect(readError(() => mspdiEntry.read(input)).code).toBe("unsupported_format");
      expect(readError(() => mppEntry.read(input)).code).toBe("not_a_container");
    }
  });

  it.each(ENTRIES)("non-XML string: %s gives not_a_container", (_, entry) => {
    for (const input of ["not a project", "", "\u{FEFF}  text <Project/>"]) {
      expect(entry.detect(input)).toBeUndefined();
      const error = readError(() => entry.read(input));
      expect(error.code).toBe("not_a_container");
      expect(error.message).toBe(NOT_A_CONTAINER);
    }
  });

  it("other bytes: not_a_container through the MPP reader, unsupported_format or malformed through /mspdi", () => {
    const other = bytesOf("not a project");
    for (const entry of [combined, mppEntry, mspdiEntry]) expect(entry.detect(other)).toBeUndefined();
    expect(readError(() => combined.read(other)).code).toBe("not_a_container");
    expect(readError(() => mppEntry.read(other)).code).toBe("not_a_container");
    const unsupported = readError(() => mspdiEntry.read(other));
    expect(unsupported.code).toBe("unsupported_format");
    expect(unsupported.identity).toBeUndefined();
    expect(readError(() => mspdiEntry.read(bytesOf(project("<Tasks>")))).code).toBe("malformed");
  });

  it("a Uint8Array over a detached buffer reads as empty input, as in 0.1.0", () => {
    const detached = () => {
      const bytes = new Uint8Array(8);
      structuredClone(bytes.buffer, { transfer: [bytes.buffer] });
      expect(bytes.byteLength).toBe(0);
      return bytes;
    };
    for (const entry of [combined, mppEntry, mspdiEntry]) expect(entry.detect(detached())).toBeUndefined();
    expect(readError(() => combined.read(detached())).code).toBe("not_a_container");
    expect(readError(() => mppEntry.read(detached())).code).toBe("not_a_container");
    const error = readError(() => mspdiEntry.read(detached()));
    expect(error.code).toBe("unsupported_format");
    expect(error.identity).toBeUndefined();
    expect(readError(() => mspdiEntry.read(new Uint8Array(0))).code).toBe(error.code);
  });

  it.each(ENTRIES)("neither bytes nor a string: %s read throws TypeError, detect gives undefined", (_, entry) => {
    for (const input of [42, null, undefined, {}, [1, 2]]) {
      expect(entry.detect(input as unknown as Uint8Array)).toBeUndefined();
      expect(() => entry.read(input as unknown as Uint8Array)).toThrow(TypeError);
    }
  });
});
