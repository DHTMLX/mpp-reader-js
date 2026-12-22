// XML fixtures and goldens for tests that run in Node and in Chromium:
// nothing here imports a Node module, so the `chromium` project can load it.
// Files are read by URL: `node:fs` in Node, `fetch` from the vitest server
// in the browser. Goldens are gzip, unpacked with `DecompressionStream`.

/** The XML fixtures copied from the Rust reference (Node checks the list). */
export const XML_FIXTURE_NAMES: readonly string[] = [
  "01_manual_basic",
  "02_auto_basic",
  "03_mixed_scheduling",
  "04_resources",
  "05_progress_and_baseline",
  "06_calendars",
  "08_advanced_compatibility",
  "08_external_dependency_source",
  "09_calendar_matrix",
  "10_assignments",
  "11_links_project16",
  "12_collapsed_project16",
  "13_costs",
];

/** Whether the test runs in a browser rather than Node with the xmldom shim. */
export const inBrowser = typeof window !== "undefined";

async function load(url: URL): Promise<Uint8Array> {
  if (inBrowser) {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return new Uint8Array(await response.arrayBuffer());
  }
  const { readFile } = await import(/* @vite-ignore */ "node:fs/promises" as string);
  return new Uint8Array(await readFile(url));
}

export function xmlFixture(name: string): Promise<Uint8Array> {
  return fixtureFile(`${name}.xml`);
}

/** Any fixture file by its name with extension, such as `01_manual_basic.mpp`. */
export function fixtureFile(file: string): Promise<Uint8Array> {
  return load(new URL(`../fixtures/mpp14/${file}`, import.meta.url));
}

/** The Rust CLI output for an XML fixture, keyed by option combination. */
export async function xmlGolden(name: string): Promise<Record<string, any>> {
  let bytes = await load(new URL(`./golden/${name}.xml.json.gz`, import.meta.url));
  // A server may already have undone the gzip (Content-Encoding).
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) {
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new DecompressionStream("gzip"));
    bytes = new Uint8Array(await new Response(stream).arrayBuffer());
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

/**
 * The JSON text of a decoded value with byte arrays written as number
 * arrays, which is how the Rust reference serializes them.
 */
export function toJson(value: unknown): string {
  return JSON.stringify(value, (_, item) => (item instanceof Uint8Array ? [...item] : item));
}

/** The MSPDI document `<Project xmlns="…">body</Project>`. */
export function project(body: string): string {
  return `<Project xmlns="http://schemas.microsoft.com/project">${body}</Project>`;
}

/** UTF-8 bytes of `text`. */
export function bytesOf(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}
