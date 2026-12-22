#!/usr/bin/env node
// Regenerates test/golden/*.json.gz from the mpp-reader Rust CLI, the
// reference this package is a port of. Each file holds the CLI output for one
// fixture under every option combination the tests compare against:
// `<stem>.json.gz` for `<stem>.mpp`, `<stem>.xml.json.gz` for `<stem>.xml`
// (the XML fixtures share their stems with the MPP ones).
//
//   node scripts/update-goldens.mjs
//
// Environment:
//   MPP_READER_RUST          the Rust repository (default: ../mpp-reader)
//   MPP_READER_CLI           a prebuilt `mpp-reader` binary, default features
//   MPP_READER_CLI_METADATA  a prebuilt binary with `document-metadata`
//
// Without the two binaries the script builds them with cargo; the
// feature-enabled build goes to its own target directory so it does not
// replace the default binary.

import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const RUST = resolve(ROOT, process.env.MPP_READER_RUST ?? "../mpp-reader");
const FIXTURES = join(ROOT, "fixtures", "mpp14");
const OUTPUT = join(ROOT, "test", "golden");

function build(features, targetDir) {
  const args = ["build", "--quiet", "-p", "mpp-reader-cli", ...features, "--target-dir", targetDir];
  execFileSync("cargo", args, { cwd: RUST, stdio: "inherit" });
  return join(targetDir, "debug", "mpp-reader");
}

const cli = process.env.MPP_READER_CLI ?? build([], join(RUST, "target"));
const cliMetadata =
  process.env.MPP_READER_CLI_METADATA ??
  build(["--features", "document-metadata"], join(RUST, "target", "document-metadata"));

const inspect = (binary, file, flags) =>
  JSON.parse(
    execFileSync(binary, ["inspect", file, ...flags], { maxBuffer: 1 << 30, encoding: "utf8" }),
  );

mkdirSync(OUTPUT, { recursive: true });
const fixtures = readdirSync(FIXTURES)
  .filter((file) => file.endsWith(".mpp") || file.endsWith(".xml"))
  .sort();
for (const name of fixtures) {
  const file = join(FIXTURES, name);
  const golden = {
    default: inspect(cli, file, []),
    known_fields_only: inspect(cli, file, ["--known-fields-only"]),
    no_custom_flags: inspect(cli, file, ["--no-custom-flags"]),
    concise: inspect(cli, file, ["--known-fields-only", "--no-custom-flags"]),
    // Only the properties and diagnostics can differ from `default`.
    document_metadata: (({ project, diagnostics }) => ({
      properties: project.properties,
      diagnostics,
    }))(inspect(cliMetadata, file, [])),
  };
  const target = join(OUTPUT, `${name.replace(/\.mpp$/, "")}.json.gz`);
  writeFileSync(target, gzipSync(JSON.stringify(golden), { level: 9 }));
  console.log(`wrote ${target}`);
}
