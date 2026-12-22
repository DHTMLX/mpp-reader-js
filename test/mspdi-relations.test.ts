// MSPDI relations, ported from Rust `mspdi_relations.rs`: `PredecessorLink`
// checked by the same rules as MPP relations. Runs in Node and in Chromium.

import { describe, expect, it } from "vitest";
import { read, type Decoded } from "../src/index.js";
import { project } from "./xml.js";

function link(predecessor: number, kind: number, crossProject: number): string {
  return (
    `<PredecessorLink><PredecessorUID>${predecessor}</PredecessorUID><Type>${kind}</Type>` +
    `<CrossProject>${crossProject}</CrossProject><LinkLag>-4800</LinkLag>` +
    "<LagFormat>7</LagFormat></PredecessorLink>"
  );
}

/** Task 1 is a summary over tasks 2 and 3; task 4 is a root. */
function decode(links: [number, string][]): Decoded {
  const task = (uid: number, level: number): string =>
    `<Task><UID>${uid}</UID><OutlineLevel>${level}</OutlineLevel>` +
    `${links
      .filter(([to]) => to === uid)
      .map(([, item]) => item)
      .join("")}</Task>`;
  return read(project(`<Tasks>${task(0, 0)}${task(1, 1)}${task(2, 2)}${task(3, 2)}${task(4, 1)}</Tasks>`));
}

describe("MSPDI relations", () => {
  it("a local link is kept whatever CrossProject says", () => {
    const decoded = decode([
      [3, link(2, 1, 1)],
      [4, link(3, 3, 0)],
    ]);
    const { relations } = decoded.project;
    expect(relations.length).toBe(2);
    const first = relations[0]!;
    expect([first.id, first.from, first.to, first.type]).toEqual([1, 2, 3, "finish_to_start"]);
    expect([first.lag.raw, first.lag.unit]).toEqual([-4_800, "days"]);
    expect(first.extended["mspdi:CrossProject"]).toEqual({ type: "text", raw: "1" });
    expect(relations[1]!.type).toBe("start_to_start");
    expect(decoded.diagnostics).toEqual([]);
  });

  it("a cross-project link to an absent task is skipped", () => {
    const external =
      "<PredecessorLink><PredecessorUID>35</PredecessorUID><Type>1</Type>" +
      "<CrossProject>1</CrossProject><CrossProjectName>C:\\other.mpp\\5</CrossProjectName>" +
      "<LinkLag>0</LinkLag><LagFormat>7</LagFormat></PredecessorLink>";
    const decoded = decode([
      [2, external],
      [4, link(3, 1, 0)],
    ]);
    expect(decoded.project.relations.length).toBe(1);
    expect(decoded.project.relations[0]!.id).toBe(2);
    const diagnostic = decoded.diagnostics[0]!;
    expect([diagnostic.severity, diagnostic.code]).toEqual(["warning", "record_skipped"]);
    expect(diagnostic.entity).toEqual({ relation: 1 });
    expect(diagnostic.stream).toBe("Project/Tasks/Task/PredecessorLink");
  });

  it("self, ancestor and task zero links are skipped", () => {
    const decoded = decode([
      [2, link(2, 1, 0)],
      [2, link(1, 1, 0)],
      [1, link(3, 1, 0)],
      [4, link(0, 1, 0)],
    ]);
    expect(decoded.project.relations).toEqual([]);
    expect(decoded.diagnostics.map((item) => item.message)).toEqual([
      // Links are read in task document order: task 1's link first.
      "relation links a task to one of its own ancestors",
      "relation links a task to itself",
      "relation refers to task unique ID zero",
    ]);
    expect(decoded.diagnostics[0]!.occurrences).toBe(2);
  });

  it("a link without a type is skipped and an unknown type is kept", () => {
    const untyped = "<PredecessorLink><PredecessorUID>2</PredecessorUID></PredecessorLink>";
    const decoded = decode([
      [3, untyped],
      [4, link(3, 7, 0)],
    ]);
    expect(decoded.project.relations.length).toBe(1);
    expect(decoded.project.relations[0]!.type).toEqual({ unknown: 7 });
    expect(decoded.diagnostics.map((item) => item.code)).toEqual(["record_skipped", "unknown_value"]);
  });

  it("links of a dropped task keep their numbers", () => {
    const text = project(
      `<Tasks>
        <Task><UID>1</UID><OutlineLevel>1</OutlineLevel></Task>
        <Task><UID>1</UID><OutlineLevel>1</OutlineLevel>${link(1, 1, 0)}</Task>
        <Task><OutlineLevel>1</OutlineLevel>${link(1, 1, 0)}</Task>
        <Task><UID>2</UID><OutlineLevel>1</OutlineLevel>${link(1, 1, 0)}</Task>
        </Tasks>`,
    );
    const decoded = read(text);
    expect(decoded.project.relations.map((item) => [item.id, item.from, item.to])).toEqual([[3, 1, 2]]);
    // Only the dropped tasks are reported, not their links.
    expect(decoded.diagnostics.map((item) => item.code)).toEqual(["duplicate_key", "record_skipped"]);
  });
});
