// The reader's handling of absent, damaged and protected streams, driven by
// a real container with individual streams replaced.

import { describe, expect, it } from "vitest";
import { Failure, ReadError } from "../src/error.js";
import { CfbContainer } from "../src/mpp/cfb.js";
import { readContainer } from "../src/mpp/index.js";
import type { Decoded } from "../src/types.js";
import { fixture, Overlay, propertyBag, put, u16le, zeros } from "./helpers.js";

const OPTIONS = { preserveUnknownFields: true, includeCustomFlags: true, documentMetadata: false };

function container(): CfbContainer {
  const opened = CfbContainer.open(fixture("10_assignments"));
  if (opened instanceof Failure) throw new Error(opened.message);
  return opened;
}

function decode(overrides: Record<string, Uint8Array | undefined | Failure>): Decoded {
  return readContainer(new Overlay(container(), new Map(Object.entries(overrides))), OPTIONS);
}

function failure(overrides: Record<string, Uint8Array | undefined | Failure>): ReadError {
  try {
    decode(overrides);
  } catch (error) {
    expect(error).toBeInstanceOf(ReadError);
    return error as ReadError;
  }
  throw new Error("expected a ReadError");
}

describe("mandatory streams", () => {
  it("reads the unmodified container", () => {
    const decoded = decode({});
    expect(decoded.source).toEqual({
      format: "mpp14",
      producer: { application: "Microsoft.Project 16.0", version: 16 },
      protection: "none",
    });
    expect(decoded.project.assignments.length).toBeGreaterThan(0);
  });

  it.each([
    ["   114/Props", "mandatory project properties stream is absent"],
    ["   114/TBkndTask/FixedMeta", "mandatory task stream is absent"],
    ["   114/TBkndTask/FixedData", "mandatory task stream is absent"],
    ["   114/TBkndTask/VarMeta", "mandatory task stream is absent"],
    ["   114/TBkndTask/Var2Data", "mandatory task stream is absent"],
  ])("fails when %s is absent", (path, message) => {
    const error = failure({ [path]: undefined });
    expect(error.code).toBe("malformed");
    expect(error.stream).toBe(path);
    expect(error.message).toBe(`malformed project file: ${message}`);
  });

  it("fails when a mandatory table does not parse", () => {
    const error = failure({ "   114/TBkndTask/FixedMeta": zeros(63) });
    expect(error.code).toBe("malformed");
    expect(error.stream).toBe("   114/TBkndTask/FixedMeta");
    expect(error.message).toBe("malformed project file: fixed metadata magic is invalid");
  });

  it("fails when a stream of an optional table cannot be read at all", () => {
    const error = failure({ "   114/TBkndCal/FixedData": new Failure("broken sector chain") });
    expect(error.code).toBe("malformed");
    expect(error.stream).toBe("   114/TBkndCal/FixedData");
  });

  it("is unsupported without an identity stream", () => {
    const error = failure({ "\u0001CompObj": undefined });
    expect(error.code).toBe("unsupported_format");
    expect(error.identity).toBeUndefined();
    expect(error.message).toBe("unsupported project format");
  });
});

describe("optional tables", () => {
  it("decodes the rest when a table's storage is absent", () => {
    const decoded = decode({
      "   114/TBkndCal/FixedMeta": undefined,
      "   114/TBkndRsc/FixedMeta": undefined,
      "   114/TBkndCons/FixedMeta": undefined,
    });
    expect(decoded.project.calendars).toEqual([]);
    expect(decoded.project.resources).toEqual([]);
    expect(decoded.project.relations).toEqual([]);
    expect(decoded.project.tasks.length).toBeGreaterThan(0);
    // No resource was decoded, so every assignment is skipped, with a warning.
    expect(decoded.project.assignments).toEqual([]);
    expect(
      decoded.diagnostics.some(
        (item) =>
          item.code === "record_skipped" &&
          item.message === "assignment refers to a resource the file does not contain",
      ),
    ).toBe(true);
    // The project calendar name no longer resolves and stays in `extended`.
    expect(decoded.project.properties.calendar).toBeUndefined();
    expect(
      decoded.diagnostics.find((item) => item.message.startsWith("project calendar name")),
    ).toMatchObject({ severity: "warning", code: "unknown_value", entity: "project" });
  });

  it("reports unparseable optional metadata instead of failing", () => {
    const decoded = decode({ "   114/TBkndRsc/FixedMeta": zeros(40) });
    expect(decoded.project.resources).toEqual([]);
    expect(decoded.diagnostics).toContainEqual({
      severity: "error",
      code: "record_truncated",
      stream: "   114/TBkndRsc/FixedMeta",
      occurrences: 1,
      message: "resource metadata could not be read: fixed metadata magic is invalid",
    });
  });

  it("never fails on a damaged assignment table", () => {
    const decoded = decode({ "   114/TBkndAssn/FixedData": new Failure("broken sector chain") });
    expect(decoded.project.assignments).toEqual([]);
    expect(decoded.diagnostics).toContainEqual({
      severity: "error",
      code: "record_truncated",
      stream: "   114/TBkndAssn/FixedData",
      occurrences: 1,
      message: "assignment stream could not be read: broken sector chain",
    });
  });
});

describe("protection", () => {
  const PASSWORD_FLAGS = 893_386_752;
  const PASSWORD_HASH = 893_386_756;
  const ENCRYPTION_CODE = 893_386_759;

  it("refuses a password-protected project", () => {
    const error = failure({
      Props14: propertyBag([
        [PASSWORD_FLAGS, u16le(1)],
        [PASSWORD_HASH, put(zeros(4), 0, [1, 2, 3, 4])],
      ]),
    });
    expect(error.code).toBe("password_protected");
    expect(error.message).toBe("the project is password protected");
  });

  it("reports the protection a readable project carries", () => {
    const protection = (flags: number): string =>
      decode({ Props14: propertyBag([[PASSWORD_FLAGS, u16le(flags)]]) }).source.protection;
    expect(protection(0)).toBe("none");
    expect(protection(1)).toBe("read_protected");
    expect(protection(2)).toBe("write_reserved");
    expect(decode({ Props14: undefined }).source.protection).toBe("none");
  });

  it("undoes legacy stream obfuscation", () => {
    // Encryption code 0xAA masks the wrapped streams with 0xFF - 0xAA.
    const mask = 0x55;
    const inner = container();
    const wrapped = [
      "   114/Props",
      ...["TBkndTask", "TBkndRsc", "TBkndCal", "TBkndCons", "TBkndAssn"].flatMap((table) => [
        `   114/${table}/FixedData`,
        `   114/${table}/Fixed2Data`,
      ]),
    ];
    const masked: Record<string, Uint8Array> = {};
    for (const path of wrapped) {
      const bytes = inner.stream(path);
      if (bytes instanceof Uint8Array) masked[path] = bytes.map((byte) => byte ^ mask);
    }
    expect(Object.keys(masked).length).toBeGreaterThan(6);
    const decoded = decode({
      Props14: propertyBag([[ENCRYPTION_CODE, u16le(0xaa)]]),
      ...masked,
    });
    const plain = decode({});
    expect(decoded.source.protection).toBe("legacy");
    expect(decoded.project).toEqual(plain.project);
    expect(decoded.diagnostics[0]).toMatchObject({
      severity: "warning",
      code: "unverified_layout",
      stream: "   114",
    });
  });

  it("rejects a root property bag that does not parse", () => {
    const error = failure({ Props14: zeros(8) });
    expect(error.code).toBe("malformed");
    expect(error.stream).toBe("Props14");
  });
});
