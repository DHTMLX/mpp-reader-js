// The MS Project XML (MSPDI) reader, Rust `formats/mspdi/mod.rs`: Project's
// "Save As XML".
//
// The reader fills the same structure as the MPP reader. Elements are matched
// by local name, so a prefixed root works as well as a default namespace.
// Assembly follows Rust's order: properties, calendars, resources (which make
// a calendar a resource calendar), the project calendar, tasks, relations,
// assignments, and the custom-field catalog. Calendars are rendered last,
// once resources have marked their resource calendars.

import { malformed } from "../error.js";
import type { ReaderOptions } from "../mpp/index.js";
import { renderCalendar } from "../mpp/calendar.js";
import { compact } from "../mpp/shared.js";
import type { Decoded, FormatId, ProjectProperties } from "../types.js";
import { readAssignments } from "./assignment.js";
import { readCalendars } from "./calendar.js";
import { clean } from "./controls.js";
import { Ctx } from "./context.js";
import { parse } from "./dom.js";
import { Fields } from "./element.js";
import { definitions } from "./extended.js";
import { readProject, resolveCalendar } from "./project.js";
import { decode, fromString, recognize, type Source } from "./prolog.js";
import { position, tooDeep } from "./positions.js";
import { readRelations } from "./relation.js";
import { readResources } from "./resource.js";
import { readTasks } from "./task.js";
import { utf8Length } from "./text.js";

export { isXml, isXmlText } from "./prolog.js";

/**
 * The deepest element nesting `read` accepts. Project's saves nest about six
 * levels; a parser that recurses per level could exhaust its stack on a
 * document nested thousands of levels deep.
 */
export const MAX_DEPTH = 256;

function source(input: Uint8Array | string): Source {
  return typeof input === "string" ? fromString(input) : decode(input);
}

export function detect(input: Uint8Array | string): FormatId | undefined {
  return recognize(source(input)) === undefined ? "mspdi" : undefined;
}

export function read(input: Uint8Array | string, options: ReaderOptions): Decoded {
  const decoded = source(input);
  const unrecognized = recognize(decoded);
  if (unrecognized) throw unrecognized;
  const { text, bom } = decoded;
  if (decoded.invalidAt !== undefined) {
    const [line, column] = position(text, text.length);
    const encoding = bom === undefined ? "UTF-16" : "UTF-8";
    throw malformed(
      `input is not valid ${encoding} at line ${line}, column ${column}`,
      undefined,
      bom === undefined ? undefined : decoded.invalidAt,
    );
  }
  const deep = tooDeep(text, MAX_DEPTH);
  if (deep !== undefined) {
    const [line, column] = position(text, deep);
    throw malformed(
      `XML elements nest deeper than ${MAX_DEPTH} levels at line ${line}, column ${column}`,
      undefined,
      bom === undefined ? undefined : bom + utf8Length(text, 0, deep),
    );
  }
  const cleaned = clean(text);
  const document = parse(cleaned.text);

  const ctx = new Ctx(options, text, bom, document);
  if (cleaned.first !== undefined) {
    ctx.diagnostics.push({
      severity: "warning",
      code: "unknown_value",
      offset: bom === undefined ? undefined : bom + utf8Length(text, 0, cleaned.first),
      occurrences: cleaned.replaced,
      message: "control character XML 1.0 forbids, raw or as a character reference, replaced with a space",
    });
  }
  const root = document.documentElement;
  const fields = Fields.collect(root, "Project", "project", ctx);
  const custom = definitions(fields.nested("ExtendedAttributes"), ctx);
  const [properties, calendarUid] = readProject(fields, ctx);
  const calendars = readCalendars(fields.nested("Calendars"), ctx);
  const resources = readResources(fields.nested("Resources"), calendars, custom, ctx);
  resolveCalendar(calendarUid, calendars, properties, fields, ctx);
  const [tasks, links] = readTasks(fields.nested("Tasks"), calendars, custom, ctx);
  const relations = readRelations(links, tasks, ctx);
  const assignments = readAssignments(fields.nested("Assignments"), tasks, resources, custom, ctx);
  properties.extended = fields.finish(ctx);
  return {
    source: { format: "mspdi", protection: "none" },
    project: {
      properties: compact<ProjectProperties>(properties),
      calendars: calendars.map((calendar) => renderCalendar(calendar, calendar.extended)),
      resources,
      tasks,
      assignments,
      relations,
      custom_fields: custom.catalog(options),
    },
    diagnostics: ctx.diagnostics.finish(),
  };
}
