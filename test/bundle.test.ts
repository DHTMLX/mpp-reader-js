// The bundle of each entry point, built as `task size` builds it: an app that imports one format
// must not ship the other format's reader. Node only.

import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * The `/mpp` cap is today's size plus ported fixes: 113 731 B, then +1 730 B
 * for the sync to Rust 0.2.0 (rate tables, fixed costs, rate scales and the
 * non-finite number report).
 * A later sync that ports fixes raises it on purpose, with the new size. The
 * minified cap is the binding one. Gzipped size varies by tool and machine
 * by more than a few bytes, so `task size` reports it and no test asserts it.
 */
const MPP_MAX_MINIFIED = 115_461;

/** The MPP container, stream, table and entity modules. */
const MPP_ONLY = [
  "cfb.ts",
  "compobj.ts",
  "document.ts",
  "table.ts",
  "fields.ts",
  "task.ts",
  "resource.ts",
  "assignment.ts",
  "index.ts",
].map((name) => `src/mpp/${name}`);

/** The minified size and the modules that contribute bytes to an entry's bundle. */
async function bundle(entry: string): Promise<{ size: number; modules: string[] }> {
  const result = await build({
    absWorkingDir: ROOT,
    entryPoints: [`src/${entry}.ts`],
    bundle: true,
    minify: true,
    format: "esm",
    platform: "neutral",
    metafile: true,
    write: false,
    logLevel: "silent",
  });
  const [output] = Object.values(result.metafile.outputs);
  const modules = Object.entries(output!.inputs)
    .filter(([, input]) => input.bytesInOutput > 0)
    .map(([path]) => path);
  return { size: result.outputFiles[0]!.contents.length, modules };
}

describe("entry point bundles", () => {
  it("/mpp has no XML reader code and stays within its size cap", async () => {
    const { size, modules } = await bundle("mpp");
    expect(modules).toContain("src/mpp/cfb.ts");
    expect(modules.filter((path) => path.startsWith("src/mspdi/"))).toEqual([]);
    expect(size).toBeLessThanOrEqual(MPP_MAX_MINIFIED);
  });

  it("/mspdi has no CFB container or MPP stream, table and entity decoding", async () => {
    const { modules } = await bundle("mspdi");
    expect(modules).toContain("src/mspdi/index.ts");
    // Shared parts (field registry, keys, unit decoders, relation rules,
    // calendar resolution) may be in it, as Rust's MSPDI reader reuses them.
    expect(modules.filter((path) => MPP_ONLY.includes(path))).toEqual([]);
  });

  it("the combined entry has both readers", async () => {
    const { modules } = await bundle("index");
    expect(modules).toContain("src/mpp/cfb.ts");
    expect(modules).toContain("src/mspdi/index.ts");
  });
});
