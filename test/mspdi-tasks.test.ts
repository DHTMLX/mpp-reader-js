// MSPDI project properties and tasks on inline documents, ported from Rust
// `mspdi_tasks.rs`. Runs in Node (xmldom shim) and in Chromium.

import { describe, expect, it } from "vitest";
import { read, type Decoded, type Task } from "../src/index.js";
import { project } from "./xml.js";

const decode = (body: string): Decoded => read(project(body));

const tasks = (items: string[]): string => `<Tasks>${items.map((task) => `<Task>${task}</Task>`).join("")}</Tasks>`;

const task = (decoded: Decoded, id: number): Task => decoded.project.tasks.find((item) => item.id === id)!;

const parents = (decoded: Decoded): [number, number | undefined][] =>
  decoded.project.tasks.map((item) => [item.id, item.parent]);

describe("MSPDI tasks", () => {
  it("parents follow outline levels and task zero is never a parent", () => {
    const decoded = decode(
      tasks([
        "<UID>0</UID><OutlineLevel>0</OutlineLevel>",
        "<UID>1</UID><OutlineLevel>1</OutlineLevel>",
        "<UID>2</UID><OutlineLevel>2</OutlineLevel>",
        "<UID>3</UID><OutlineLevel>3</OutlineLevel>",
        "<UID>4</UID><OutlineLevel>2</OutlineLevel>",
        "<UID>5</UID><OutlineLevel>1</OutlineLevel>",
      ]),
    );
    expect(parents(decoded)).toEqual([
      [0, undefined],
      [1, undefined],
      [2, 1],
      [3, 2],
      [4, 1],
      [5, undefined],
    ]);
    expect(decoded.project.tasks.filter((item) => item.summary === true).map((item) => item.id)).toEqual([1, 2]);
    expect(decoded.diagnostics).toEqual([]);
  });

  it("an outline gap attaches to the nearest shallower task", () => {
    const decoded = decode(
      tasks([
        "<UID>0</UID><OutlineLevel>0</OutlineLevel>",
        "<UID>1</UID><OutlineLevel>2</OutlineLevel>",
        "<UID>2</UID><OutlineLevel>1</OutlineLevel>",
        "<UID>3</UID><OutlineLevel>3</OutlineLevel>",
      ]),
    );
    expect(parents(decoded)).toEqual([
      [0, undefined],
      [1, undefined],
      [2, undefined],
      [3, 2],
    ]);
    const gaps = decoded.diagnostics.filter((item) => item.code === "unknown_value");
    expect(gaps.length).toBe(1);
    expect(gaps[0]!.occurrences).toBe(2);
    expect(gaps[0]!.entity).toEqual({ task: 1 });
    expect(gaps[0]!.field).toBe("mspdi:OutlineLevel");
    expect(gaps[0]!.stream).toBe("Project/Tasks/Task");
  });

  it("a file without task zero derives the same parents", () => {
    const decoded = decode(
      tasks(["<UID>1</UID><OutlineLevel>1</OutlineLevel>", "<UID>2</UID><OutlineLevel>2</OutlineLevel>"]),
    );
    expect(parents(decoded)).toEqual([
      [1, undefined],
      [2, 1],
    ]);
    expect(decoded.diagnostics).toEqual([]);
  });

  it("a null task is kept and is never a parent", () => {
    const decoded = decode(
      tasks([
        "<UID>1</UID><OutlineLevel>1</OutlineLevel>",
        "<UID>7</UID><IsNull>1</IsNull>",
        "<UID>2</UID><OutlineLevel>2</OutlineLevel>",
      ]),
    );
    expect(parents(decoded)).toEqual([
      [1, undefined],
      [7, undefined],
      [2, 1],
    ]);
    expect(task(decoded, 7).extended["mspdi:IsNull"]).toEqual({ type: "text", raw: "1" });
  });

  it("a repeated task UID keeps the first", () => {
    const decoded = decode(tasks(["<UID>3</UID><Name>first</Name>", "<UID>3</UID><Name>second</Name>"]));
    expect(decoded.project.tasks.length).toBe(1);
    expect(task(decoded, 3).name).toBe("first");
    expect(decoded.diagnostics.length).toBe(1);
    expect(decoded.diagnostics[0]!.code).toBe("duplicate_key");
    expect(decoded.diagnostics[0]!.severity).toBe("warning");
  });

  it("summary is derived and open is never set", () => {
    const decoded = decode(
      tasks([
        "<UID>1</UID><OutlineLevel>1</OutlineLevel><Summary>1</Summary>",
        "<UID>2</UID><OutlineLevel>2</OutlineLevel><Summary>0</Summary>",
        "<UID>3</UID><OutlineLevel>1</OutlineLevel><Summary>1</Summary>",
      ]),
    );
    expect(task(decoded, 1).summary).toBe(true);
    expect(task(decoded, 2).summary).toBeUndefined();
    expect(task(decoded, 3).summary).toBeUndefined();
    expect(decoded.project.tasks.every((item) => item.open === undefined)).toBe(true);
    expect(task(decoded, 1).extended["mspdi:Summary"]).toBeUndefined();
  });

  it("notes are plain text with UTF-8 raw bytes", () => {
    const decoded = decode(tasks(["<UID>1</UID><Notes>Call &amp; confirm — résumé</Notes>"]));
    const notes = task(decoded, 1).notes!;
    expect(notes.text).toBe("Call & confirm — résumé");
    expect(notes.raw).toEqual(new TextEncoder().encode("Call & confirm — résumé"));
  });

  it("timephased data and baselines are one opaque notice per kind", () => {
    const nested = "<Baseline><Number>0</Number></Baseline><TimephasedData><Type>1</Type></TimephasedData>";
    const decoded = decode(tasks([`<UID>1</UID>${nested}`, `<UID>2</UID>${nested}`]));
    expect(decoded.diagnostics.map((item) => [item.severity, item.code, item.stream, item.occurrences])).toEqual([
      ["info", "opaque_content", "Project/Tasks/Task/Baseline", 2],
      ["info", "opaque_content", "Project/Tasks/Task/TimephasedData", 2],
    ]);
  });

  it("diagnostics carry the element byte offset", () => {
    const text = project(tasks(["<UID>1</UID>", "<UID>1</UID>"]));
    const decoded = read(text);
    expect(decoded.diagnostics[0]!.offset).toBe(text.lastIndexOf("<Task>"));
  });

  it("a CalendarUID of -1 means none", () => {
    const decoded = decode(tasks(["<UID>1</UID><CalendarUID>-1</CalendarUID>"]));
    expect(task(decoded, 1).calendar).toBeUndefined();
    expect(decoded.diagnostics).toEqual([]);
    expect(task(decoded, 1).extended["mspdi:CalendarUID"]).toBeUndefined();
  });

  it("a CalendarUID that names no calendar is absent and reported", () => {
    const decoded = decode(
      "<Calendars><Calendar><UID>1</UID><BaseCalendarUID>-1</BaseCalendarUID></Calendar></Calendars>" +
        tasks(["<UID>1</UID><CalendarUID>1</CalendarUID>", "<UID>2</UID><CalendarUID>7</CalendarUID>"]),
    );
    expect(task(decoded, 1).calendar).toBe(1);
    expect(task(decoded, 2).calendar).toBeUndefined();
    expect(decoded.diagnostics.length).toBe(1);
    expect(decoded.diagnostics[0]!.code).toBe("unknown_value");
    expect(decoded.diagnostics[0]!.entity).toEqual({ task: 2 });
    expect(task(decoded, 2).extended["mspdi:CalendarUID"]).toEqual({ type: "text", raw: "7" });
  });

  it("text split by a comment is read whole", () => {
    const decoded = decode(
      tasks([
        "<UID>1</UID><Name>Hello<!-- c --> World</Name>",
        "<UID>2</UID><Name><!-- c -->Lead</Name><Notes>a<?pi x?>b</Notes>",
      ]),
    );
    expect(task(decoded, 1).name).toBe("Hello World");
    expect(task(decoded, 2).name).toBe("Lead");
    expect(task(decoded, 2).notes?.text).toBe("ab");
  });

  it("HonorConstraints is read inverted", () => {
    expect(decode("<HonorConstraints>0</HonorConstraints>").project.properties.honor_constraints).toBe(true);
    expect(decode("<HonorConstraints>1</HonorConstraints>").project.properties.honor_constraints).toBe(false);
  });

  it("base values use domain units", () => {
    const decoded = decode(
      tasks([
        "<UID>1</UID><Duration>PT40H0M0S</Duration>" +
          "<DurationFormat>39</DurationFormat><Work>PT1H40M0S</Work><Cost>200000</Cost>" +
          "<LevelingDelay>9600</LevelingDelay><LevelingDelayFormat>8</LevelingDelayFormat>" +
          "<ConstraintType>2</ConstraintType><ConstraintDate>2027-01-04T08:00:00</ConstraintDate>",
      ]),
    );
    const value = task(decoded, 1);
    expect([value.duration!.raw, value.duration!.estimated]).toEqual([24_000, true]);
    expect(value.work).toEqual({ raw: 100_000, hours: 100_000 / 60_000 });
    expect(value.cost).toEqual({ raw: 200_000, amount: 2_000 });
    expect([value.leveling_delay!.raw, value.leveling_delay!.unit]).toEqual([9_600, "elapsed_days"]);
    expect(value.constraint).toEqual({ kind: "must_start_on", date: "2027-01-04T08:00:00" });
  });

  it("a value that does not parse is kept as text", () => {
    const decoded = decode(tasks(["<UID>1</UID><Start>soon</Start>"]));
    const value = task(decoded, 1);
    expect(value.start).toBeUndefined();
    expect(value.extended["mspdi:Start"]).toEqual({ type: "text", raw: "soon" });
    expect(decoded.diagnostics[0]!.code).toBe("unknown_value");
    expect(decoded.diagnostics[0]!.field).toBe("mspdi:Start");
  });

  it("extra elements land under element keys", () => {
    const body = tasks([
      "<UID>1</UID><FreeSlack>43200</FreeSlack><Hyperlink/><Critical>1</Critical><Critical>0</Critical>",
    ]);
    const decoded = decode(body);
    const { extended } = task(decoded, 1);
    expect(extended["mspdi:FreeSlack"]).toEqual({ type: "text", raw: "43200" });
    expect(extended["mspdi:Critical"]).toEqual({ type: "text", raw: "1" });
    expect(extended["mspdi:Hyperlink"]).toBeUndefined();
    expect(decoded.diagnostics.length).toBe(1);
    expect(decoded.diagnostics[0]!.code).toBe("duplicate_key");
    expect(decoded.diagnostics[0]!.field).toBe("mspdi:Critical");

    const concise = read(project(body), { preserveUnknownFields: false });
    expect(task(concise, 1).extended).toEqual({});
  });

  it("an unreadable value is reported as dropped without preserved fields", () => {
    const text = project(tasks(["<UID>1</UID><Start>soon</Start>"]));
    const decoded = read(text, { preserveUnknownFields: false });
    expect(task(decoded, 1).extended).toEqual({});
    const { message } = decoded.diagnostics[0]!;
    expect(message).not.toContain("kept");
    expect(message).toContain("dropped");
    expect(read(text).diagnostics[0]!.message.endsWith("it is kept as text")).toBe(true);
  });
});
