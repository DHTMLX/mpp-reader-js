// Probe of the XML parser the MSPDI reader stands on: the platform
// DOMParser in Chromium, and the @xmldom/xmldom shim in Node. It pins the
// behaviors the reader relies on and how each parser treats the inputs
// Rust's roxmltree rejects.

import { describe, expect, it } from "vitest";
import { parse as parseXml } from "../src/mspdi/dom.js";

const NS = "http://schemas.microsoft.com/project";
const ROOT = '<Project xmlns="' + NS + '">';

/** Whether the parser is the Node shim rather than a browser's own. */
const shim = typeof window === "undefined";

interface ShimOptions {
  onError?: (level: string, message: string) => void;
  normalizeLineEndings?: (text: string) => string;
}

/** Browsers ignore the constructor argument; xmldom reads its options from it. */
const Parser = (): new (options?: ShimOptions) => DOMParser =>
  globalThis.DOMParser as unknown as new (options?: ShimOptions) => DOMParser;

/**
 * xmldom's `error` and `warning` levels are fatal, except its
 * warning about a literal U+FFFD, which is valid XML.
 */
function strict(level: string, message: string): void {
  if (level === "warning" && message.startsWith("Unicode replacement character")) return;
  throw new Error(level + ": " + message);
}

const withTitle = (body: string): string => ROOT + "<Title>" + body + "</Title></Project>";

/** The document, or how the parser reported a syntax error. */
function parse(text: string, options: ShimOptions = { onError: strict }): Document | string {
  let document: Document;
  try {
    document = new (Parser())(options).parseFromString(text, "text/xml");
  } catch (error) {
    return "thrown " + (error as Error).name;
  }
  return document.getElementsByTagName("parsererror").length > 0 ? "parsererror" : document;
}

function parsed(text: string, options?: ShimOptions): Document {
  const document = parse(text, options);
  if (typeof document === "string") throw new Error("not parsed: " + document);
  return document;
}

/** The text and CDATA children of `<Title>body</Title>`, joined, as the reader joins them. */
function title(body: string, options?: ShimOptions): string {
  const element = parsed(withTitle(body), options).getElementsByTagNameNS("*", "Title")[0]!;
  return [...element.childNodes]
    .filter((node) => node.nodeType === 3 || node.nodeType === 4)
    .map((node) => node.nodeValue)
    .join("");
}


describe("valid documents", () => {
  it("names elements by local name under a default namespace or a prefix", () => {
    const document = parsed('<p:Project xmlns:p="' + NS + '"><p:Title>x</p:Title></p:Project>');
    const root = document.documentElement;
    expect([root.localName, root.namespaceURI]).toEqual(["Project", NS]);
    expect(root.getElementsByTagNameNS(NS, "Title")[0]?.localName).toBe("Title");
    expect(parsed(withTitle("x")).getElementsByTagNameNS(NS, "Title").length).toBe(1);
  });

  it("splits text at comments, CDATA and instructions; joined, it is whole", () => {
    expect(title("a<!-- c -->b<![CDATA[<c>]]>d<?pi x?>e")).toBe("ab<c>de");
  });

  it("normalizes CRLF and a lone CR to LF", () => {
    expect(title("a\r\nb\rc")).toBe("a\nb\nc");
  });

  it("decodes predefined entities and character references", () => {
    expect(title("&amp;&lt;&gt;&quot;&apos;&#65;&#x1F600;&#13;")).toBe("&<>\"'A\u{1F600}\r");
  });

  it("keeps whitespace-only text", () => {
    expect(title("  \n ")).toBe("  \n ");
  });

  it("accepts a literal U+FFFD in text and in a comment", () => {
    expect(title("a\u{FFFD}b<!-- \u{FFFD} -->")).toBe("a\u{FFFD}b");
  });

  // XML 1.0, which roxmltree and Chromium follow, ends lines only at CR and
  // LF. xmldom's default follows XML 1.1 and turns NEL, LS and PS into LF;
  // the reader passes an XML 1.0 `normalizeLineEndings`,
  // which browsers ignore.
  it("keeps NEL, LS and PS with the reader's parser options, as XML 1.0 does", () => {
    const element = parseXml(withTitle("a\u{85}b\u{2028}c\u{2029}d\r\u{85}e")).getElementsByTagNameNS(NS, "Title")[0]!;
    expect(element.textContent).toBe("a\u{85}b\u{2028}c\u{2029}d\n\u{85}e");
  });

  it("reads a literal U+FFFD with the reader's parser options", () => {
    const element = parseXml(withTitle("a\u{FFFD}b<!-- \u{FFFD} -->")).getElementsByTagNameNS(NS, "Title")[0]!;
    expect(element.textContent).toBe("a\u{FFFD}b");
  });

  it("parses a document nested 256 levels deep", () => {
    const inner = 254;
    const text = ROOT + "<Tasks>" + "<a>".repeat(inner) + "</a>".repeat(inner) + "</Tasks></Project>";
    expect(typeof parse(text)).not.toBe("string");
  });

  it("reports a syntax error as a thrown ParseError (xmldom) or a parsererror element", () => {
    const outcome = parse(ROOT + "\n  <Tasks>\n  </Task>\n</Project>");
    expect(outcome).toBe(shim ? "thrown ParseError" : "parsererror");
  });
});

/**
 * Inputs Rust `a0f0ccf` rejects as `malformed` (its CLI, 2026-12-21), except
 * the two it reads, replacing the reference with U+FFFD. `silent`: xmldom
 * reports nothing and builds a document even with the reader's `onError`.
 */
const MALFORMED: readonly { name: string; text: string; rust: "malformed" | "reads"; silent?: true }[] = [
  { name: "mismatched end tag", text: ROOT + "\n  <Tasks>\n  </Task>\n</Project>", rust: "malformed" },
  { name: "truncated end tag", text: ROOT + "<Title>x</Tit", rust: "malformed" },
  { name: "unclosed root", text: ROOT + "<Title>x</Title>", rust: "malformed" },
  { name: "undefined entity", text: withTitle("&foo;"), rust: "malformed" },
  { name: "< in text", text: withTitle("a < b"), rust: "malformed" },
  { name: "unquoted attribute", text: ROOT + "<Title a=1>x</Title></Project>", rust: "malformed" },
  { name: "attribute without value", text: ROOT + "<Title a>x</Title></Project>", rust: "malformed" },
  {
    name: "attributes without a space",
    text: '<Project xmlns="' + NS + '" a="1"b="2"><Title>x</Title></Project>',
    rust: "malformed",
  },
  { name: "]]> in text", text: withTitle("a]]>b"), rust: "malformed", silent: true },
  { name: "bare &", text: withTitle("a & b"), rust: "malformed", silent: true },
  { name: "reference without ;", text: withTitle("a &amp b"), rust: "malformed" },
  { name: "&#xFFFF;", text: withTitle("&#xFFFF;"), rust: "malformed", silent: true },
  { name: "&#xFFFE;", text: withTitle("&#xFFFE;"), rust: "malformed", silent: true },
  { name: "raw U+FFFE", text: withTitle("a\u{FFFE}b"), rust: "malformed", silent: true },
  { name: "raw U+FFFF", text: withTitle("a\u{FFFF}b"), rust: "malformed", silent: true },
  { name: "&#;", text: withTitle("&#;"), rust: "malformed", silent: true },
  { name: "&#xZZ;", text: withTitle("&#xZZ;"), rust: "malformed" },
  {
    name: "repeated attribute",
    text: '<Project xmlns="' + NS + '" a="1" a="2"><Title>x</Title></Project>',
    rust: "malformed",
  },
  { name: "< in an attribute value", text: '<Project xmlns="' + NS + '" a="<"><Title>x</Title></Project>', rust: "malformed" },
  { name: "two roots", text: withTitle("x") + ROOT + "</Project>", rust: "malformed" },
  { name: "text after the root", text: withTitle("x") + "tail", rust: "malformed" },
  { name: "unbound prefix", text: ROOT + "<q:Title>x</q:Title></Project>", rust: "malformed" },
  { name: "invalid element name", text: ROOT + "<1a/></Project>", rust: "malformed" },
  { name: "second XML declaration", text: '<?xml version="1.0"?>' + ROOT + '<?xml version="1.0"?></Project>', rust: "malformed" },
  { name: "-- in a comment", text: ROOT + "<!-- a -- b --></Project>", rust: "malformed" },
  // roxmltree reads these as U+FFFD: a suspected Rust bug (todo.md Backlog).
  { name: "&#xD800;", text: withTitle("&#xD800;"), rust: "reads", silent: true },
  { name: "&#x110000;", text: withTitle("&#x110000;"), rust: "reads", silent: true },
];

describe("malformed inputs", () => {
  it.each(MALFORMED.filter((row) => !shim || !row.silent))("$name is a syntax error", ({ text }) => {
    expect(parse(text)).toBe(shim ? "thrown ParseError" : "parsererror");
  });

  // Node-shim behavior: xmldom builds a
  // document for these even with the strict onError.
  it.runIf(shim).each(MALFORMED.filter((row) => row.silent))("xmldom accepts $name silently", ({ text }) => {
    expect(typeof parse(text)).not.toBe("string");
  });
});

describe.runIf(shim)("xmldom line ends", () => {
  it("turns NEL, LS and PS into LF by default (XML 1.1 rules)", () => {
    expect(title("a\u{85}b\u{2028}c\u{2029}d\r\u{85}e")).toBe("a\nb\nc\nd\ne");
  });

  it("keeps them with an XML 1.0 normalizeLineEndings option", () => {
    const options = { onError: strict, normalizeLineEndings: (text: string) => text.replace(/\r\n?/g, "\n") };
    expect(title("a\u{85}b\u{2028}c\u{2029}d\r\u{85}e", options)).toBe("a\u{85}b\u{2028}c\u{2029}d\n\u{85}e");
  });
});
