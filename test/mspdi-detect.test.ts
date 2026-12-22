// Format dispatch and MSPDI recognition, ported from Rust `mspdi_detect.rs`:
// `detect` and `read` agree on every input, and errors follow the
// `ReadError` mapping for XML. For errors the DOMParser reports, only the
// code is the contract; the reader's own errors keep Rust's
// messages and offsets. Also string input, the missing parser and
// invalid character references.

import { describe, expect, it } from "vitest";
import { detect, read, ReadError } from "../src/index.js";
import { MISSING_PARSER } from "../src/mspdi/dom.js";
import { bytesOf, fixtureFile, inBrowser, project } from "./xml.js";

const ROOT = '<Project xmlns="http://schemas.microsoft.com/project">';

const mspdi = (body: string): string => `${ROOT}<SaveVersion>14</SaveVersion>${body}</Project>`;

function utf16le(text: string): Uint8Array {
  const bytes = new Uint8Array(2 + text.length * 2);
  bytes.set([0xff, 0xfe]);
  for (let index = 0; index < text.length; index += 1) {
    bytes[2 + index * 2] = text.charCodeAt(index) & 0xff;
    bytes[3 + index * 2] = text.charCodeAt(index) >> 8;
  }
  return bytes;
}

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const result = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    result.set(part, at);
    at += part.length;
  }
  return result;
};

const BOM = Uint8Array.of(0xef, 0xbb, 0xbf);

/** A title with a raw vertical tab and three references to control characters. */
const CONTROLS = "<Title>a\u{0B}b&#x0B;c&#11;d&#x1F;</Title>";

const broken = `${ROOT}\n  <Tasks>\n  </Task>\n</Project>`;

/** Every input of this file, by name. */
async function inputs(): Promise<[string, Uint8Array][]> {
  return [
    ["mpp", await fixtureFile("01_manual_basic.mpp")],
    ["xml fixture", await fixtureFile("10_assignments.xml")],
    ["utf-8", bytesOf(mspdi(""))],
    ["utf-8 bom", concat(BOM, bytesOf(mspdi("")))],
    ["utf-16le", utf16le(mspdi(""))],
    [
      "prefixed root",
      bytesOf('<p:Project xmlns:p="http://schemas.microsoft.com/project"><p:Title>x</p:Title></p:Project>'),
    ],
    [
      "comments first",
      bytesOf(`<?xml version="1.0" encoding="UTF-8"?>\n<!-- saved -->\n<?pi?>\n${mspdi("")}`),
    ],
    ["other xml", bytesOf("<root><a/></root>")],
    ["no namespace", bytesOf("<Project><Name>x</Name></Project>")],
    ["doctype", bytesOf(`<!DOCTYPE Project>${mspdi("")}`)],
    ["other xml broken", bytesOf("<Other><a></b>")],
    ["broken before root", bytesOf("<!-- never closed")],
    ["mspdi broken", bytesOf(broken)],
    ["mspdi broken utf-16", utf16le(broken)],
    ["control characters", bytesOf(mspdi(CONTROLS))],
    ["us-ascii", bytesOf(`<?xml version='1.0' encoding='us-ascii'?>${mspdi("")}`)],
    ["ascii", bytesOf(`<?xml version="1.0" encoding="ASCII"?>${mspdi("")}`)],
    [
      "us-ascii not utf-8",
      concat(
        bytesOf(`<?xml version='1.0' encoding='us-ascii'?>${ROOT}<Title>`),
        Uint8Array.of(0xe9),
        bytesOf("</Title></Project>"),
      ),
    ],
    ["windows-1252", bytesOf(`<?xml version='1.0' encoding='windows-1252'?>${mspdi("")}`)],
    ["random", Uint8Array.of(0x13, 0x37, 0x00, 0xff, 0x42)],
    ["empty", new Uint8Array(0)],
  ];
}

async function input(name: string): Promise<Uint8Array> {
  return (await inputs()).find(([candidate]) => candidate === name)![1];
}

/** The error `read` throws, which must be a `ReadError`. */
function failure(input: Uint8Array | string): ReadError {
  try {
    read(input);
  } catch (error) {
    if (error instanceof ReadError) return error;
    throw error;
  }
  throw new Error("read succeeded");
}

/** Whether `read` gets past recognition: it decodes, or fails as `malformed`. */
function recognized(input: Uint8Array | string): boolean {
  try {
    read(input);
    return true;
  } catch (error) {
    if (!(error instanceof ReadError)) throw error;
    return error.code !== "not_a_container" && error.code !== "unsupported_format";
  }
}

describe("detect and read", () => {
  it("agree on every input", async () => {
    for (const [name, bytes] of await inputs()) {
      expect(recognized(bytes), name).toBe(detect(bytes) !== undefined);
    }
  });

  it("detect and read MSPDI inputs", async () => {
    for (const [name, bytes] of (await inputs()).slice(1, 7)) {
      expect(detect(bytes), name).toBe("mspdi");
      expect(read(bytes).source, name).toEqual({ format: "mspdi", protection: "none" });
      expect(Object.keys(read(bytes).source), name).toEqual(["format", "protection"]);
    }
    expect(detect(await input("mpp"))).toBe("mpp14");
  });

  it("keep SaveVersion as an extended element", () => {
    const decoded = read(bytesOf(mspdi("")));
    expect(decoded.project.properties.extended["mspdi:SaveVersion"]).toEqual({ type: "text", raw: "14" });
    const prefixed = read(
      bytesOf('<p:Project xmlns:p="http://schemas.microsoft.com/project"><p:Title>x</p:Title></p:Project>'),
    );
    expect(prefixed.project.properties.title).toBe("x");
  });

  it("report non-MSPDI XML as an unsupported format", async () => {
    const error = async (name: string) => {
      const { code, identity } = failure(await input(name));
      return { code, identity };
    };
    const unsupported = (identity?: string) => ({ code: "unsupported_format", identity });
    expect(await error("other xml")).toEqual(unsupported("root"));
    expect(await error("no namespace")).toEqual(unsupported("Project"));
    expect(await error("other xml broken")).toEqual(unsupported("Other"));
    expect(await error("doctype")).toEqual(unsupported());
    expect(await error("broken before root")).toEqual(unsupported());
    expect(await error("windows-1252")).toEqual(unsupported("XML encoding windows-1252"));
    expect(await error("random")).toEqual({ code: "not_a_container", identity: undefined });
    expect(await error("empty")).toEqual({ code: "not_a_container", identity: undefined });
  });

  it("the not_a_container message names both formats", () => {
    expect(failure(new Uint8Array(0)).message).toBe(
      "input is neither a Compound File Binary container nor an XML document",
    );
  });
});

describe("malformed XML", () => {
  // Rust names roxmltree's line, column and offset; a DOMParser gives none,
  // so only the code is compared.
  it("a syntax error after an MSPDI root is malformed, with no offset", () => {
    for (const input of [bytesOf(broken), concat(BOM, bytesOf(broken)), utf16le(broken), broken]) {
      const error = failure(input);
      expect(error.code).toBe("malformed");
      expect(error.offset).toBeUndefined();
      expect(error.message).toMatch(/^malformed project file: XML syntax error: ./);
    }
  });

  it("invalid UTF-8 after an MSPDI root is malformed at its offset", () => {
    const head = bytesOf(mspdi("<Title>"));
    const error = failure(concat(head, Uint8Array.of(0xff), bytesOf("</Title>")));
    expect(error.code).toBe("malformed");
    expect(error.offset).toBe(head.length);
    expect(error.message).toContain("input is not valid UTF-8 at line 1, column");
  });

  const nested = (depth: number): string => {
    // The root and `Tasks` are two levels.
    const inner = depth - 2;
    return mspdi(`<Tasks>${"<a>".repeat(inner)}${"</a>".repeat(inner)}</Tasks>`);
  };

  it("nesting deeper than the limit is malformed, not a crash", () => {
    expect(read(bytesOf(nested(256)))).toBeDefined();
    const text = nested(257);
    const error = failure(bytesOf(text));
    expect(error.code).toBe("malformed");
    expect(error.offset).toBe(text.lastIndexOf("<a>"));
    expect(error.message).toContain("deeper than 256 levels");
    const deep = bytesOf(nested(100_000));
    expect(failure(deep).code).toBe("malformed");
    expect(detect(deep)).toBe("mspdi");
  });

  it("truncated and corrupted documents never fail otherwise and still agree", async () => {
    const bytes = await fixtureFile("12_collapsed_project16.xml");
    const variants: Uint8Array[] = [];
    for (let end = 0; end < bytes.length; end += 37) variants.push(bytes.slice(0, end));
    for (let at = 0; at < bytes.length; at += 53) {
      const corrupted = bytes.slice();
      corrupted[at]! ^= 0xa5;
      variants.push(corrupted);
    }
    for (const variant of variants) expect(recognized(variant)).toBe(detect(variant) !== undefined);
  }, 60_000);

  it("ASCII declarations read as UTF-8", async () => {
    for (const name of ["us-ascii", "ascii"]) {
      const bytes = await input(name);
      expect(detect(bytes), name).toBe("mspdi");
      expect(read(bytes), name).toBeDefined();
    }
    const error = failure(await input("us-ascii not utf-8"));
    expect(error.code).toBe("malformed");
    expect(error.message).toContain("not valid UTF-8");
  });
});

describe("control characters", () => {
  it("are replaced with one warning", () => {
    const text = mspdi(CONTROLS);
    expect(detect(bytesOf(text))).toBe("mspdi");
    const decoded = read(bytesOf(text));
    expect(decoded.project.properties.title).toBe("a b c d ");
    const warnings = decoded.diagnostics.filter((item) => item.severity !== "info");
    expect(warnings).toEqual([
      {
        severity: "warning",
        code: "unknown_value",
        offset: text.indexOf("\u{0B}"),
        occurrences: 4,
        message:
          "control character XML 1.0 forbids, raw or as a character reference, replaced with a space",
      },
    ]);
    // The same document in UTF-16 reads the same, without offsets.
    const utf16 = read(utf16le(text));
    expect(utf16.project.properties.title).toBe("a b c d ");
    expect(utf16.diagnostics[0]!.offset).toBeUndefined();
  });

  it("offsets after a replaced reference point into the input", () => {
    const broken = `${ROOT}<Title>&#x0B;&#11;</Title><Tasks></Task></Project>`;
    expect(failure(bytesOf(broken)).code).toBe("malformed");

    const text = mspdi("<Title>&#11;</Title><Tasks><Task><UID>1</UID><UID>2</UID></Task></Tasks>");
    const duplicate = read(bytesOf(text)).diagnostics.find((item) => item.code === "duplicate_key");
    expect(duplicate?.offset).toBe(text.lastIndexOf("<UID>"));
  });
});

describe("string input", () => {
  it("reads XML text as its UTF-8 bytes", () => {
    const text = mspdi("<Title>résumé \u{1F600}</Title><Tasks><Task><UID>1</UID><UID>2</UID></Task></Tasks>");
    expect(read(text)).toEqual(read(bytesOf(text)));
    const duplicate = read(text).diagnostics[0]!;
    expect(duplicate.offset).toBe(bytesOf(text.slice(0, text.lastIndexOf("<UID>"))).length);
    // A leading U+FEFF counts as the 3-byte UTF-8 byte order mark.
    expect(read("\u{FEFF}" + text)).toEqual(read(concat(BOM, bytesOf(text))));
    expect(read("\u{FEFF}" + text).diagnostics[0]!.offset).toBe(duplicate.offset! + 3);
  });

  it("checks the declared encoding as for bytes", () => {
    const error = failure(`<?xml version='1.0' encoding='windows-1252'?>${mspdi("")}`);
    expect([error.code, error.identity]).toEqual(["unsupported_format", "XML encoding windows-1252"]);
  });

  it("a string that is not XML is not a container", () => {
    for (const text of ["", "hello", "\u{FEFF}", "  x<a/>"]) {
      expect(failure(text).code, text).toBe("not_a_container");
      expect(detect(text), text).toBeUndefined();
    }
  });

  it("detect takes a string", () => {
    expect(detect(mspdi(""))).toBe("mspdi");
    expect(detect(" \r\n\u{FEFF}" + mspdi(""))).toBeUndefined();
    expect(detect("\u{FEFF} \n" + mspdi(""))).toBe("mspdi");
    expect(detect("<root/>")).toBeUndefined();
    expect(detect("<!DOCTYPE Project>" + mspdi(""))).toBeUndefined();
  });
});

describe("without globalThis.DOMParser", () => {
  async function withoutParser(run: () => Promise<void> | void): Promise<void> {
    const scope = globalThis as { DOMParser?: unknown };
    const saved = scope.DOMParser;
    scope.DOMParser = undefined;
    try {
      await run();
    } finally {
      scope.DOMParser = saved;
    }
  }

  it("reading XML throws a plain Error naming the parser", async () => {
    await withoutParser(() => {
      let thrown: unknown;
      try {
        read(mspdi(""));
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown).not.toBeInstanceOf(ReadError);
      expect((thrown as Error).message).toBe(MISSING_PARSER);
      expect(MISSING_PARSER).toContain("globalThis.DOMParser");
      expect(MISSING_PARSER).toContain("Node.js or a web worker");
      expect(MISSING_PARSER).toContain("@xmldom/xmldom");
    });
  });

  it("MPP input, detect and the checks before parsing need none", async () => {
    const mpp = await fixtureFile("01_manual_basic.mpp");
    await withoutParser(() => {
      expect(read(mpp).source.format).toBe("mpp14");
      expect(detect(mspdi(""))).toBe("mspdi");
      expect(failure("<root/>").code).toBe("unsupported_format");
      expect(failure(concat(bytesOf(mspdi("<Title>")), Uint8Array.of(0xff))).code).toBe("malformed");
      expect(failure(mspdi("<a>".repeat(300))).code).toBe("malformed");
    });
  });
});

// roxmltree reads these references as U+FFFD (a suspected
// Rust bug); browsers reject them, and the reader does not rewrite them. The
// xmldom shim accepts them silently.
describe("references to invalid code points", () => {
  it.each(["&#xD800;", "&#x110000;"])("%s is malformed in a browser and read by the Node shim", (reference) => {
    const text = mspdi(`<Title>a${reference}b</Title>`);
    if (inBrowser) {
      expect(failure(text).code).toBe("malformed");
    } else {
      expect(read(text).project.properties.title).toMatch(/^a.+b$/su);
    }
  });
});

describe("the project wrapper", () => {
  it("reads an empty project", () => {
    expect(read(project("")).project.tasks).toEqual([]);
  });
});
