// MSPDI custom fields: the `ExtendedAttributes` catalog and entity values,
// ported from Rust `mspdi_custom_fields.rs`. Runs in Node (xmldom shim) and
// in Chromium.

import { describe, expect, it } from "vitest";
import { read, type Decoded, type Extended, type ReadOptions } from "../src/index.js";
import { project, toJson } from "./xml.js";

const decode = (body: string): Decoded => read(project(body));

const TASK_TEXT1 = 0x0b40_0033;
const TASK_NUMBER1 = 0x0b40_0057;
const TASK_COST1 = 0x0b40_006a;
const TASK_DURATION1 = 0x0b40_0067;
const TASK_DATE1 = 0x0b40_0109;
/** Not in the MPP registry; resolved through the definition's `FieldName`. */
const TASK_FLAG1 = 0x0b40_0048;
/** An enterprise field ID the registry does not describe. */
const TASK_ENTERPRISE = 0x0b40_8001;
const RESOURCE_TEXT1 = 0x0c40_0008;
const ASSIGNMENT_TEXT1 = 0x0f40_0058;

const definition = (id: number, name: string, alias: string): string =>
  `<ExtendedAttribute><FieldID>${id}</FieldID><FieldName>${name}</FieldName><Alias>${alias}</Alias></ExtendedAttribute>`;

const value = (id: number, text: string): string =>
  `<ExtendedAttribute><FieldID>${id}</FieldID><Value>${text}</Value></ExtendedAttribute>`;

function document(): string {
  const definitions = [
    definition(TASK_NUMBER1, "Number1", "Priority Band"),
    definition(TASK_FLAG1, "Flag1", "Reviewed"),
    definition(RESOURCE_TEXT1, "Text1", "Department"),
  ].join("");
  const taskValues = [
    value(TASK_TEXT1, "hello"),
    value(TASK_NUMBER1, "5"),
    value(TASK_COST1, "12500"),
    `<ExtendedAttribute><FieldID>${TASK_DURATION1}</FieldID><Value>PT16H0M0S</Value><DurationFormat>7</DurationFormat></ExtendedAttribute>`,
    value(TASK_DATE1, "2027-01-04T08:00:00"),
    value(TASK_FLAG1, "1"),
    value(TASK_ENTERPRISE, "North"),
  ].join("");
  return `<Project xmlns="http://schemas.microsoft.com/project">
        <ExtendedAttributes>${definitions}</ExtendedAttributes>
        <Tasks><Task><UID>1</UID>${taskValues}</Task>
        <Task><UID>2</UID>${value(TASK_NUMBER1, "many")}</Task></Tasks>
        <Resources><Resource><UID>1</UID><Name>A</Name>${value(RESOURCE_TEXT1, "Ops")}</Resource></Resources>
        <Assignments><Assignment><UID>1</UID><TaskUID>1</TaskUID><ResourceUID>1</ResourceUID>${value(ASSIGNMENT_TEXT1, "on site")}</Assignment></Assignments>
        </Project>`;
}

const decodeDocument = (options: ReadOptions = {}): Decoded => read(document(), options);

const task = (decoded: Decoded, id: number): Extended => decoded.project.tasks.find((item) => item.id === id)!.extended;

const native = (id: number): string => `mspdi:0x${id.toString(16).toUpperCase().padStart(8, "0")}`;

it("values land in shared slots typed by kind", () => {
  const decoded = decodeDocument();
  const values = task(decoded, 1);
  expect(values.text1).toEqual({ type: "text", raw: "hello" });
  expect(values.number1).toEqual({ type: "number", raw: 5 });
  expect(values.cost1).toMatchObject({ type: "cost", amount: 125 });
  expect(values.duration1).toMatchObject({ type: "duration", raw: 9_600, unit: "days" });
  expect(values.date1).toEqual({ type: "date", raw: "2027-01-04T08:00:00" });
  expect(values.flag1).toEqual({ type: "flag", raw: true });
  const resource = decoded.project.resources.find((item) => item.id === 1)!.extended;
  expect(resource.text1).toEqual({ type: "text", raw: "Ops" });
  const assignment = decoded.project.assignments.find((item) => item.id === 1)!.extended;
  expect(assignment.text1).toEqual({ type: "text", raw: "on site" });
});

it("an unresolved field ID keeps a native key with text", () => {
  const decoded = decodeDocument();
  expect(task(decoded, 1)[native(TASK_ENTERPRISE)]).toEqual({ type: "text", raw: "North" });
  expect(native(TASK_ENTERPRISE)).toBe("mspdi:0x0B408001");
  // Only the mistyped value is diagnosed.
  expect(decoded.diagnostics.filter((item) => item.code === "unknown_value").length).toBe(1);
  const mistyped = task(decoded, 2);
  expect(mistyped[native(TASK_NUMBER1)]).toEqual({ type: "text", raw: "many" });
  expect(mistyped.number1).toBeUndefined();
});

it("the catalog keeps task definitions with aliases", () => {
  const decoded = decodeDocument();
  expect(decoded.project.custom_fields.definitions.map((item) => [item.key, item.name])).toEqual([
    ["number1", "Priority Band"],
    ["flag1", "Reviewed"],
  ]);
});

it("read options drop native keys and flags as for MPP", () => {
  const decoded = decodeDocument({ preserveUnknownFields: false, includeCustomFlags: false });
  const values = task(decoded, 1);
  expect(values[native(TASK_ENTERPRISE)]).toBeUndefined();
  expect(values.flag1).toBeUndefined();
  expect(values.number1).toEqual({ type: "number", raw: 5 });
  // Only shared slots are left; their keys carry no format prefix.
  expect(Object.keys(values).every((key) => !key.includes(":"))).toBe(true);
  expect(decoded.project.custom_fields.definitions.map((item) => item.key)).toEqual(["number1"]);
});

/** Microsoft's `PjField` constants for fields the MPP registry does not list. */
const TASK_FLAG11 = 188_743_972;
const TASK_OUTLINE_CODE2 = 188_744_098;
const RESOURCE_FLAG10 = 205_521_022;
const RESOURCE_OUTLINE_CODE1 = 205_521_174;

it("flags and outline codes resolve by field ID without an English definition", () => {
  const text = `<Project xmlns="http://schemas.microsoft.com/project">
        <ExtendedAttributes>${definition(TASK_FLAG1, "Attribut1", "Geprüft")}</ExtendedAttributes>
        <Tasks><Task><UID>1</UID>${[value(TASK_FLAG1, "1"), value(TASK_FLAG11, "0"), value(TASK_OUTLINE_CODE2, "A.1")].join("")}</Task></Tasks>
        <Resources><Resource><UID>1</UID><Name>A</Name>${[value(RESOURCE_FLAG10, "1"), value(RESOURCE_OUTLINE_CODE1, "Ops")].join("")}</Resource></Resources>
        </Project>`;
  const decoded = read(text);
  const values = task(decoded, 1);
  expect(values.flag1).toEqual({ type: "flag", raw: true });
  expect(values.flag11).toEqual({ type: "flag", raw: false });
  expect(values.outline_code2).toEqual({ type: "text", raw: "A.1" });
  const resource = decoded.project.resources.find((item) => item.id === 1)!.extended;
  expect(resource.flag10).toEqual({ type: "flag", raw: true });
  expect(resource.outline_code1).toEqual({ type: "text", raw: "Ops" });
  expect(decoded.diagnostics).toEqual([]);

  const concise = read(text, { includeCustomFlags: false });
  expect(Object.keys(task(concise, 1))).toEqual(["outline_code2"]);
});

/**
 * The parts of a result these documents exercise, as JSON text (key order
 * counts), cut so that the Rust strings below stay as captured.
 */
function relevantParts(decoded: Decoded): string {
  return toJson({
    props: decoded.project.properties,
    tasks: decoded.project.tasks,
    cf: decoded.project.custom_fields,
    diags: decoded.diagnostics.filter((item) => !/^Project\/(Calendars|Resources|Assignments)/.test(item.stream ?? "")),
  });
}

// Expected values are the Rust CLI's output for the same
// documents, cut to those parts.
describe("custom field values", () => {
  it("resolve slots by registry, PjField constant and FieldName, as Rust", () => {
    const decoded = decode(
      "<ExtendedAttributes><ExtendedAttribute><FieldID>188743731</FieldID><FieldName>Text1</FieldName><Alias>Owner</Alias></ExtendedAttribute><ExtendedAttribute><FieldID>188743752</FieldID><FieldName>Flag1</FieldName></ExtendedAttribute><ExtendedAttribute><FieldID>188809215</FieldID><FieldName>Text5</FieldName><Alias>Mystery</Alias></ExtendedAttribute><ExtendedAttribute><FieldID>205520904</FieldID><FieldName>Text1</FieldName><Alias>ResText</Alias></ExtendedAttribute><ExtendedAttribute><FieldName>Text2</FieldName></ExtendedAttribute><ExtendedAttribute><FieldID>188743731</FieldID></ExtendedAttribute></ExtendedAttributes><Tasks><Task><UID>1</UID><ExtendedAttribute><FieldID>188743731</FieldID><Value>Ann</Value></ExtendedAttribute><ExtendedAttribute><FieldID>188743752</FieldID><Value>1</Value></ExtendedAttribute><ExtendedAttribute><FieldID>188743767</FieldID><Value>abc</Value></ExtendedAttribute><ExtendedAttribute><FieldID>188809215</FieldID><Value>x</Value></ExtendedAttribute><ExtendedAttribute><FieldID>188743680</FieldID><Value>raw</Value></ExtendedAttribute><ExtendedAttribute><FieldID>188743731</FieldID><Value>Bob</Value></ExtendedAttribute><ExtendedAttribute><Value>none</Value></ExtendedAttribute><ExtendedAttribute><FieldID>188743783</FieldID><Value>PT8H0M0S</Value><DurationFormat>5</DurationFormat></ExtendedAttribute></Task></Tasks>",
    );
    expect(relevantParts(decoded)).toBe(
      "{\"props\":{\"extended\":{}},\"tasks\":[{\"id\":1,\"extended\":{\"text1\":{\"type\":\"text\",\"raw\":\"Ann\"},\"flag1\":{\"type\":\"flag\",\"raw\":true},\"mspdi:0x0B400057\":{\"type\":\"text\",\"raw\":\"abc\"},\"text5\":{\"type\":\"text\",\"raw\":\"x\"},\"mspdi:0x0B400000\":{\"type\":\"text\",\"raw\":\"raw\"},\"duration1\":{\"type\":\"duration\",\"raw\":4800,\"unit\":\"hours\",\"minutes\":480,\"estimated\":false}}}],\"cf\":{\"definitions\":[{\"key\":\"text1\",\"name\":\"Owner\"},{\"key\":\"flag1\"},{\"key\":\"text5\",\"name\":\"Mystery\"}]},\"diags\":[{\"severity\":\"warning\",\"code\":\"record_skipped\",\"stream\":\"Project/ExtendedAttributes/ExtendedAttribute\",\"offset\":518,\"entity\":\"project\",\"occurrences\":1,\"message\":\"custom field definition has no readable FieldID\"},{\"severity\":\"warning\",\"code\":\"duplicate_key\",\"stream\":\"Project/ExtendedAttributes/ExtendedAttribute\",\"offset\":585,\"entity\":\"project\",\"occurrences\":1,\"message\":\"repeated custom field definition; the first is kept\"},{\"severity\":\"warning\",\"code\":\"unknown_value\",\"stream\":\"Project/Tasks/Task/ExtendedAttribute\",\"offset\":866,\"entity\":{\"task\":1},\"field\":\"number1\",\"occurrences\":1,\"message\":\"custom field value does not match its field type; it is kept as text\"},{\"severity\":\"warning\",\"code\":\"duplicate_key\",\"stream\":\"Project/Tasks/Task/ExtendedAttribute\",\"offset\":1119,\"entity\":{\"task\":1},\"field\":\"text1\",\"occurrences\":1,\"message\":\"repeated custom field value; the first is kept\"},{\"severity\":\"warning\",\"code\":\"record_skipped\",\"stream\":\"Project/Tasks/Task/ExtendedAttribute\",\"offset\":1204,\"entity\":{\"task\":1},\"occurrences\":1,\"message\":\"custom field value has no readable FieldID\"}]}",
    );
  });

  it("drop flags without custom flags and native keys without unknown fields", () => {
    const text = project(
      "<ExtendedAttributes><ExtendedAttribute><FieldID>188743752</FieldID></ExtendedAttribute></ExtendedAttributes>" +
        "<Tasks><Task><UID>1</UID><ExtendedAttribute><FieldID>188743752</FieldID><Value>1</Value></ExtendedAttribute>" +
        "<ExtendedAttribute><FieldID>188743680</FieldID><Value>raw</Value></ExtendedAttribute></Task></Tasks>",
    );
    expect(read(text, { includeCustomFlags: false }).project.tasks[0]!.extended).toEqual({
      "mspdi:0x0B400000": { type: "text", raw: "raw" },
    });
    expect(read(text, { includeCustomFlags: false }).project.custom_fields).toEqual({ definitions: [] });
    expect(read(text, { preserveUnknownFields: false }).project.tasks[0]!.extended).toEqual({
      flag1: { type: "flag", raw: true },
    });
  });
});
