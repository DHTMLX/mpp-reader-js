import { describe, expect, it } from "vitest";
import { detect, read, ReadError, readWithOptions } from "../src/index.js";
import { fixture } from "./helpers.js";

const SAMPLE = fixture("07_resources_and_custom_fields");

/** Replaces the first occurrence of an ASCII string in a copy of `bytes`. */
function patchAscii(bytes: Uint8Array, find: string, replacement: string): Uint8Array {
  const patched = bytes.slice();
  const needle = [...find].map((character) => character.charCodeAt(0));
  const at = patched.findIndex((_, start) =>
    needle.every((byte, index) => patched[start + index] === byte),
  );
  expect(at).toBeGreaterThan(0);
  patched.set(
    [...replacement].map((character) => character.charCodeAt(0)),
    at,
  );
  return patched;
}

function readError(action: () => unknown): ReadError {
  try {
    action();
  } catch (error) {
    expect(error).toBeInstanceOf(ReadError);
    return error as ReadError;
  }
  throw new Error("expected a ReadError");
}

/** Collects the path of every `undefined` property value in a structure. */
function undefinedPaths(value: unknown, path = "$", found: string[] = []): string[] {
  if (value === undefined) found.push(path);
  else if (Array.isArray(value)) {
    value.forEach((item, index) => undefinedPaths(item, `${path}[${index}]`, found));
  } else if (value !== null && typeof value === "object" && !(value instanceof Uint8Array)) {
    for (const [key, item] of Object.entries(value)) undefinedPaths(item, `${path}.${key}`, found);
  }
  return found;
}

describe("detect", () => {
  it("identifies a project file", () => {
    expect(detect(SAMPLE)).toBe("mpp14");
  });

  it("returns undefined for input no reader claims, and never throws", () => {
    expect(detect(new TextEncoder().encode("not a project"))).toBeUndefined();
    expect(detect(new Uint8Array(0))).toBeUndefined();
    expect(detect(SAMPLE.subarray(0, 600))).toBeUndefined();
    expect(detect(patchAscii(SAMPLE, "MSProject.MPP14", "MSProject.MPP09"))).toBeUndefined();
    expect(detect("text" as unknown as Uint8Array)).toBeUndefined();
  });

  it("recognizes templates and the global file", () => {
    expect(detect(patchAscii(SAMPLE, "MSProject.MPP14", "MSProject.MPT14"))).toBe("mpp14");
  });
});

describe("read", () => {
  it("accepts an ArrayBuffer, a typed-array view and a Node.js Buffer alike", () => {
    const expected = read(SAMPLE);
    const padded = new Uint8Array(SAMPLE.length + 7);
    padded.set(SAMPLE, 3);
    expect(read(SAMPLE.slice().buffer)).toEqual(expected);
    expect(read(padded.subarray(3, 3 + SAMPLE.length))).toEqual(expected);
    expect(read(Buffer.from(SAMPLE))).toEqual(expected);
  });

  it("rejects a value that is not bytes", () => {
    expect(() => read("text" as unknown as Uint8Array)).toThrow(TypeError);
  });

  it("is deterministic and leaves its input untouched", () => {
    const input = SAMPLE.slice();
    const first = read(input);
    expect(read(input)).toEqual(first);
    expect(input).toEqual(SAMPLE);
  });

  it("returns absent optional fields as missing properties", () => {
    const decoded = read(SAMPLE);
    expect(undefinedPaths(decoded)).toEqual([]);
    const task = decoded.project.tasks.find((item) => item.summary === undefined);
    expect(task).toBeDefined();
    expect("summary" in task!).toBe(false);
  });

  it("returns raw bytes as Uint8Array values that own their memory", () => {
    const input = SAMPLE.slice();
    const decoded = read(input);
    const binary = Object.values(decoded.project.properties.extended).find(
      (value) => value.type === "binary",
    );
    expect(binary?.raw).toBeInstanceOf(Uint8Array);
    expect((binary!.raw as Uint8Array).buffer).not.toBe(input.buffer);
  });

  it("applies the options of the WebAssembly-compatible signature", () => {
    expect(readWithOptions(SAMPLE, true)).toEqual(read(SAMPLE));
    expect(readWithOptions(SAMPLE, false, null)).toEqual(
      read(SAMPLE, { preserveUnknownFields: false }),
    );
    expect(readWithOptions(SAMPLE, false, false)).toEqual(
      read(SAMPLE, { preserveUnknownFields: false, includeCustomFlags: false }),
    );
  });

  it("omits native keys and their diagnostics when unknown fields are not preserved", () => {
    const concise = read(SAMPLE, { preserveUnknownFields: false });
    const keys = [
      concise.project.properties,
      ...concise.project.tasks,
      ...concise.project.resources,
      ...concise.project.assignments,
    ].flatMap((entity) => Object.keys(entity.extended));
    expect(keys.some((key) => key.startsWith("mpp14:"))).toBe(false);
    expect(concise.diagnostics.some((item) => item.code === "unknown_field")).toBe(false);
    expect(keys).toContain("flag1");
  });

  it("omits the custom flags from tasks and the catalog on request", () => {
    const decoded = read(SAMPLE, { includeCustomFlags: false });
    const isFlag = (key: string): boolean => /^flag\d+$/.test(key);
    expect(decoded.project.tasks.some((task) => Object.keys(task.extended).some(isFlag))).toBe(
      false,
    );
    expect(decoded.project.custom_fields.definitions.some((item) => isFlag(item.key))).toBe(false);
    expect(decoded.project.tasks.some((task) => task.milestone !== undefined)).toBe(true);
  });
});

describe("read errors", () => {
  it("reports input that is not a container", () => {
    const error = readError(() => read(new TextEncoder().encode("not a project")));
    expect(error.code).toBe("not_a_container");
    expect(error.message).toBe("input is not a Compound File Binary container");
    expect(error.name).toBe("ReadError");
  });

  it("reports a container that is not a supported project format", () => {
    const error = readError(() =>
      read(patchAscii(SAMPLE, "MSProject.MPP14", "MSProject.MPP09")),
    );
    expect(error.code).toBe("unsupported_format");
    expect(error.identity).toBe("MSProject.MPP09");
    expect(error.message).toBe("unsupported project format: MSProject.MPP09");
  });

  it("reports a container too damaged to reach the tables", () => {
    const error = readError(() => read(SAMPLE.subarray(0, 4096)));
    expect(error.code).toBe("malformed");
    expect(error.message).toMatch(/^malformed project file: /);
  });
});
