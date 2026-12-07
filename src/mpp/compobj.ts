import { u32 } from "./scalars.js";

export interface Identity {
  application: string;
  version: number | undefined;
  /** The format identity, when it is one this reader supports. */
  format: string | undefined;
  formatIdentity: string;
}

const SUPPORTED = new Set(["MSProject.MPP14", "MSProject.MPT14", "MSProject.GLOBAL14"]);

// Malformed input decodes with U+FFFD; a leading BOM is content.
const UTF8 = new TextDecoder("utf-8", { ignoreBOM: true });

/** Parses the `\u0001CompObj` stream that names the producer and format. */
export function parse(bytes: Uint8Array): Identity | undefined {
  const cursor = { offset: 28 };
  const application = string(bytes, cursor);
  const formatIdentity = string(bytes, cursor);
  const classIdentity = string(bytes, cursor);
  if (application === undefined || formatIdentity === undefined || classIdentity === undefined) {
    return undefined;
  }
  return {
    application,
    version: producerVersion(application),
    format: SUPPORTED.has(formatIdentity) ? formatIdentity : undefined,
    formatIdentity,
  };
}

function string(bytes: Uint8Array, cursor: { offset: number }): string | undefined {
  const length = u32(bytes, cursor.offset);
  if (length === undefined) return undefined;
  cursor.offset += 4;
  if (length === 0 || length > 1 << 20) return undefined;
  if (cursor.offset + length > bytes.length) return undefined;
  let raw = bytes.subarray(cursor.offset, cursor.offset + length);
  cursor.offset += length;
  if (raw[raw.length - 1] === 0) raw = raw.subarray(0, raw.length - 1);
  return UTF8.decode(raw);
}

/** `"Microsoft.Project 14.0"` and `"Microsoft.Project.16.0"` both name a version. */
export function producerVersion(application: string): number | undefined {
  if (!application.endsWith(".0")) return undefined;
  const last = application.slice(0, -2).split(/[.\t\n\f\r ]/).pop() ?? "";
  if (!/^\+?[0-9]+$/.test(last)) return undefined;
  const version = Number(last);
  return version <= 0xffff_ffff ? version : undefined;
}
