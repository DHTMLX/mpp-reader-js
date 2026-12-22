// Unit tests of the MSPDI reader's own scanners and value parsers, ported
// from the Rust `#[cfg(test)]` modules of `formats/mspdi/` (`prolog.rs`,
// `controls.rs`, `mod.rs`, `scalars.rs`), plus the start-tag offset index
// and the Rust-grammar edge cases.

import { describe, expect, it } from "vitest";
import { unsupportedFormat } from "../src/error.js";
import { clean } from "../src/mspdi/controls.js";
import { position, startTagOffsets, tooDeep } from "../src/mspdi/positions.js";
import { decode, fromString, isXml, recognize, validUpTo } from "../src/mspdi/prolog.js";
import * as scalars from "../src/mspdi/scalars.js";
import { trim, utf8Length } from "../src/mspdi/text.js";
import { bytesOf } from "./xml.js";

const recognized = (text: string) => recognize(decode(bytesOf(text)));
const NS = "http://schemas.microsoft.com/project";

function utf16(text: string, bigEndian = false): Uint8Array {
  const bytes = [bigEndian ? 0xfe : 0xff, bigEndian ? 0xff : 0xfe];
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    bytes.push(...(bigEndian ? [unit >> 8, unit & 0xff] : [unit & 0xff, unit >> 8]));
  }
  return Uint8Array.from(bytes);
}

describe("prolog", () => {
  it("the root needs the MSPDI namespace", () => {
    expect(recognized(`<Project xmlns="${NS}">`)).toBeUndefined();
    expect(recognized(`<p:Project xmlns:p="${NS}"/>`)).toBeUndefined();
    expect(recognized("<Project>")).toEqual(unsupportedFormat("Project"));
    expect(recognized(`<p:Project xmlns="${NS}">`)).toEqual(unsupportedFormat("p:Project"));
  });

  it("the prolog may hold a declaration, comments and instructions", () => {
    const text = `\u{FEFF}<?xml version='1.0' encoding='UTF-8'?>\n<!-- c -->\n<?pi x?>\n<Project xmlns='${NS}'>`;
    expect(recognized(text)).toBeUndefined();
    expect(recognized("<?xml version='1.0' encoding='windows-1252'?><Project/>")).toEqual(
      unsupportedFormat("XML encoding windows-1252"),
    );
    for (const ascii of ["us-ascii", "ASCII"]) {
      expect(recognized(`<?xml version='1.0' encoding='${ascii}'?><Project xmlns='${NS}'/>`)).toBeUndefined();
    }
    expect(recognized("<!DOCTYPE Project><Project/>")).toEqual(unsupportedFormat());
    expect(recognized("<!-- open")).toEqual(unsupportedFormat());
    expect(recognized("<Project xmlns=")).toEqual(unsupportedFormat());
  });

  it("UTF-16 input decodes with its byte order mark", () => {
    const text = `<Project xmlns='${NS}'/>`;
    const bytes = utf16(text);
    expect(isXml(bytes)).toBe(true);
    const source = decode(bytes);
    expect(source.bom).toBeUndefined();
    expect(source.invalidAt).toBeUndefined();
    expect(recognize(source)).toBeUndefined();
    expect(recognize(decode(utf16(text, true)))).toBeUndefined();
  });

  it("the XML predicate skips whitespace only", () => {
    expect(isXml(bytesOf(" \r\n\t<a/>"))).toBe(true);
    expect(isXml(Uint8Array.of(0xef, 0xbb, 0xbf, 0x3c, 0x61, 0x2f, 0x3e))).toBe(true);
    expect(isXml(new Uint8Array(0))).toBe(false);
    expect(isXml(bytesOf("x<a/>"))).toBe(false);
    expect(isXml(Uint8Array.of(0xd0, 0xcf, 0x11, 0xe0))).toBe(false);
  });

  it("finds where UTF-8 stops being valid, as Rust's valid_up_to", () => {
    expect(validUpTo(bytesOf("abc"))).toBe(3);
    expect(validUpTo(Uint8Array.of(0x61, 0xff, 0x62))).toBe(1);
    // Overlong, surrogate and beyond-U+10FFFF encodings are invalid.
    expect(validUpTo(Uint8Array.of(0x61, 0xc0, 0x80))).toBe(1);
    expect(validUpTo(Uint8Array.of(0x61, 0xed, 0xa0, 0x80))).toBe(1);
    expect(validUpTo(Uint8Array.of(0x61, 0xf4, 0x90, 0x80, 0x80))).toBe(1);
    // A truncated sequence at the end.
    expect(validUpTo(Uint8Array.of(0x61, 0xe2, 0x82))).toBe(1);
    expect(validUpTo(bytesOf("é€\u{1F600}"))).toBe(9);
    expect(decode(Uint8Array.of(0x3c, 0x61, 0xff)).invalidAt).toBe(2);
  });

  it("stops UTF-16 at an unpaired surrogate", () => {
    const bytes = Uint8Array.of(0xff, 0xfe, 0x3c, 0x00, 0x00, 0xd8, 0x61, 0x00);
    const source = decode(bytes);
    expect(source.text).toBe("<");
    expect(source.invalidAt).toBeDefined();
    expect(decode(Uint8Array.of(0xff, 0xfe, 0x3c, 0x00, 0x61)).invalidAt).toBe(4);
  });

  it("reads a string as UTF-8: U+FEFF is a 3-byte mark, an unpaired surrogate U+FFFD", () => {
    expect(fromString("\u{FEFF}<a/>")).toEqual({ text: "<a/>", bom: 3, invalidAt: undefined });
    expect(fromString("<a>\u{D800}</a>").text).toBe("<a>\u{FFFD}</a>");
    expect(fromString("<a>\u{1F600}</a>").text).toBe("<a>\u{1F600}</a>");
  });
});

describe("controls", () => {
  it("controls and their references become spaces", () => {
    const cleaned = clean("<a>x\u{0B}y&#x0B;z&#11;w&#x000c;\tv&#10;&#x41;</a>");
    expect(cleaned.text).toBe("<a>x y z w \tv&#10;&#x41;</a>");
    expect([cleaned.replaced, cleaned.first]).toEqual([4, 4]);
  });

  it("references stay literal in comments, CDATA and instructions", () => {
    const text = "<a><!-- &#x0B; --><![CDATA[&#11;]]><?p &#1;?>&#1;</a>";
    expect(clean(text).text).toBe("<a><!-- &#x0B; --><![CDATA[&#11;]]><?p &#1;?> </a>");
    expect(clean("<a><![CDATA[\u{01}]]></a>").text).toBe("<a><![CDATA[ ]]></a>");
  });

  // Rust maps parser positions back through the replaced references; the
  // reader takes element offsets from the source text instead, so only the
  // first replacement's source position is kept.
  it("the first replacement is a position in the source", () => {
    const cleaned = clean("a&#11;b&#x0B;c\u{01}d");
    expect(cleaned.text).toBe("a b c d");
    expect([cleaned.replaced, cleaned.first]).toEqual([3, 1]);
  });

  it("clean text is returned as it is", () => {
    const text = "<a>&amp;&#x20;\r\n\t</a>";
    expect(clean(text)).toEqual({ text, replaced: 0, first: undefined });
  });

  it("leaves references to other characters and malformed ones alone", () => {
    for (const text of ["&#X0B;", "&#;", "&#x;", "&#0000000011;", "&#xG;", "&#11", "&#x20;"]) {
      expect(clean(text).replaced, text).toBe(0);
    }
    expect(clean("&#00000011;").text).toBe(" ");
  });
});

describe("positions", () => {
  it("nesting scan counts only open elements", () => {
    const nested = "<a x='>'><b/><!-- <c><c> --><![CDATA[<d>]]><?p <e>?><f></f></a>";
    expect(tooDeep(nested, 2)).toBeUndefined();
    expect(tooDeep("<a><b><c/></b></a>", 1)).toBe(3);
    expect(tooDeep("<a><b></b><b></b></a>", 2)).toBeUndefined();
  });

  // Rust indexes bytes; the reader indexes UTF-16 code units and counts
  // columns in characters, as Rust does. Rust's `byte_offset` maps a parser's
  // line and column back, which a DOMParser does not give; it is not ported.
  it("positions are lines and character columns", () => {
    const text = "ab\ncé\nx";
    expect(position(text, 0)).toEqual([1, 1]);
    expect(position(text, 3)).toEqual([2, 1]);
    expect(position(text, 5)).toEqual([2, 3]);
    expect(position("\u{1F600}x", 2)).toEqual([1, 2]);
    expect(position(text, 100)).toEqual([3, 2]);
  });

  it("indexes start tags by UTF-8 byte offset, skipping what is not one", () => {
    const text =
      "<?xml version='1.0'?><!-- <x> --><a q='>'>é<b/><![CDATA[<y>]]><?p <z>?><c >\u{1F600}</c></a>";
    const expected = ["<a", "<b/>", "<c "].map((tag) => utf8Length(text, 0, text.indexOf(tag)));
    expect(startTagOffsets(text)).toEqual(expected);
    expect(startTagOffsets("<a><b x='1")).toEqual([0]);
  });
});

describe("text helpers follow Rust", () => {
  it("trims Unicode White_Space: U+0085 but not U+FEFF", () => {
    expect(trim("\u{85} a \u{3000}")).toBe("a");
    expect(trim("\u{FEFF}a")).toBe("\u{FEFF}a");
  });
});

describe("scalars", () => {
  it("dates are civil and validated", () => {
    expect(scalars.dateTime("2027-01-04T08:00:00")).toBe("2027-01-04T08:00:00");
    expect(scalars.dateTime("2024-02-29T23:59:30.5+02:00")).toBe("2024-02-29T23:59:30");
    expect(scalars.dateTime("2027-01-04")).toBe("2027-01-04T00:00:00");
    expect(scalars.dateTime("2023-02-29T00:00:00")).toBeUndefined();
    expect(scalars.dateTime("2027-13-01T00:00:00")).toBeUndefined();
    expect(scalars.dateTime("2027-01-04T24:00:00")).toBeUndefined();
    expect(scalars.dateTime("tomorrow")).toBeUndefined();
  });

  it("times of day are tenths of a minute", () => {
    expect(scalars.timeTenths("08:00:00")).toBe(4_800);
    expect(scalars.timeTenths("00:00:00")).toBe(0);
    expect(scalars.timeTenths("24:00:00")).toBe(14_400);
    expect(scalars.timeTenths("24:01:00")).toBeUndefined();
  });

  it("ISO durations become tenths and thousandths of a minute", () => {
    const value = scalars.duration("PT40H0M0S", 7)!;
    expect([value.raw, value.unit, value.estimated]).toEqual([24_000, "days", false]);
    const estimated = scalars.duration("PT8H0M0S", 39)!;
    expect([estimated.raw, estimated.estimated]).toEqual([4_800, true]);
    expect(scalars.duration("-PT8H0M0S", 7)!.raw).toBe(-4_800);
    expect(scalars.duration("P1DT0H0M0S", 8)!.raw).toBe(14_400);
    expect(scalars.duration("PT0H0M30S", 3)!.raw).toBe(5);
    expect(scalars.work("PT1H40M0S")!.raw).toBe(100_000);
    expect(scalars.work("PT0H0M0S")!.raw).toBe(0);
    expect(scalars.duration("P1Y", 7)).toBeUndefined();
    expect(scalars.duration("PT", 7)).toBeUndefined();
    expect(scalars.duration("8h", 7)).toBeUndefined();
  });

  it("integer durations keep their tenths", () => {
    const lag = scalars.tenths("-4800", 7)!;
    expect([lag.raw, lag.unit]).toEqual([-4_800, "days"]);
    expect(scalars.tenths("9600", 8)!.unit).toBe("elapsed_days");
  });

  it("units, costs and rates use domain scales", () => {
    expect(scalars.units("0.50")!.raw).toBe(5_000);
    expect(scalars.units("2")!.raw).toBe(20_000);
    expect(scalars.cost("200000")).toEqual({ raw: 200_000, amount: 2_000 });
    expect(scalars.cost("NaN")).toBeUndefined();
    expect(scalars.rate("40", 2)).toEqual({ raw: 40, unit: "hours" });
    expect(scalars.rate("3", 8)!.unit).toBe("flat");
  });

  it("a number that overflows its scale is not read", () => {
    expect(scalars.units("1e300")!.raw).toBe(1e300 * 10_000);
    expect(scalars.units("1e305")).toBeUndefined();
    expect(scalars.units("-1e305")).toBeUndefined();
    // Overflows in thousandths of a minute, and already in minutes.
    expect(scalars.work("PT0H1e306M0S")).toBeUndefined();
    expect(scalars.work("PT1e308H0M0S")).toBeUndefined();
    expect(scalars.isoMinutes("PT1e308H0M0S")).toBeUndefined();
  });

  it("GUIDs keep textual byte order", () => {
    expect(scalars.guid("{000039B7-8BBE-4CEB-82C4-FA8C0B400057}")).toBe("000039b7-8bbe-4ceb-82c4-fa8c0b400057");
    expect(scalars.guid("000039B7-8BBE-4CEB-82C4")).toBeUndefined();
    expect(scalars.guid("zz0039B7-8BBE-4CEB-82C4-FA8C0B400057")).toBeUndefined();
  });

  it("booleans and codes", () => {
    expect(scalars.boolean("1")).toBe(true);
    expect(scalars.boolean("false")).toBe(false);
    expect(scalars.boolean("2")).toBeUndefined();
    expect(scalars.code("39")).toBe(39);
    expect(scalars.code("70000")).toBeUndefined();
  });

  // Rust's grammars, not Number().
  it("integers follow Rust's i64 grammar", () => {
    expect(scalars.integer("")).toBeUndefined();
    expect(scalars.integer("0x10")).toBeUndefined();
    expect(scalars.integer("+5")).toBe(5);
    expect(scalars.integer(" 5 ")).toBe(5);
    expect(scalars.integer("1e3")).toBeUndefined();
    expect(scalars.integer("5.0")).toBeUndefined();
    expect(scalars.integer("-")).toBeUndefined();
    expect(scalars.integer("9223372036854775807")).toBe(9223372036854775807);
    expect(scalars.integer("9223372036854775808")).toBeUndefined();
    expect(scalars.integer("-9223372036854775808")).toBe(-9223372036854775808);
    expect(scalars.integer("\u{85}7\u{85}")).toBe(7);
    expect(scalars.integer("\u{FEFF}7")).toBeUndefined();
    expect(scalars.i32("2147483648")).toBeUndefined();
  });

  it("numbers follow Rust's f64 grammar and must be finite", () => {
    expect(scalars.number("")).toBeUndefined();
    expect(scalars.number("0x10")).toBeUndefined();
    expect(scalars.number("+5")).toBe(5);
    expect(scalars.number(" 5 ")).toBe(5);
    expect(scalars.number("1e3")).toBe(1_000);
    expect(scalars.number("5.")).toBe(5);
    expect(scalars.number(".5")).toBe(0.5);
    expect(scalars.number(".")).toBeUndefined();
    expect(scalars.number("inf")).toBeUndefined();
    expect(scalars.number("1e400")).toBeUndefined();
    expect(scalars.number("1_000")).toBeUndefined();
    expect(scalars.number("\u{FEFF}1")).toBeUndefined();
  });

  it("durations round half away from zero, as Rust's f64::round", () => {
    expect(scalars.duration("PT0H0M3S", 3)!.raw).toBe(1);
    expect(scalars.duration("-PT0H0M3S", 3)!.raw).toBe(-1);
    expect(Object.is(scalars.duration("-PT0H0M0S", 3)!.raw, 0)).toBe(true);
  });

  it("seconds and GUID bytes take Rust's leading + where its parsers do", () => {
    expect(scalars.timeTenths("08:00:+6")).toBe(4_801);
    // A date splits its time at the zone sign first.
    expect(scalars.dateTime("2027-01-04T08:00:+5")).toBeUndefined();
    expect(scalars.guid("+0000000-0000-0000-0000-000000000000")).toBe("00000000-0000-0000-0000-000000000000");
  });
});
