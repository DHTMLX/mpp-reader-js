// A read-only Compound File Binary (OLE2) container, [MS-CFB].
//
// This follows the read path of the Rust `cfb` crate (version 0.10, in its
// permissive mode) that the reference implementation is built on: the same
// structural checks, in the same order, with the same messages. A file one
// implementation rejects is therefore rejected by the other, for the same
// stated reason. The sector tables and the directory are validated on open;
// a stream's bytes are assembled when it is asked for.

import { Failure, type Result } from "../error.js";

export interface Container {
  /** The bytes of a stream, `undefined` when the path does not exist. */
  stream(path: string): Result<Uint8Array | undefined>;
}

const SIGNATURE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];

export function hasSignature(bytes: Uint8Array): boolean {
  return bytes.length >= 8 && SIGNATURE.every((byte, index) => bytes[index] === byte);
}

const HEADER_LENGTH = 512;
const DIRECTORY_ENTRY_LENGTH = 128;
const HEADER_DIFAT_ENTRIES = 109;
const BYTE_ORDER_MARK = 0xfffe;
const MINI_SECTOR_SHIFT = 6;
const MINI_SECTOR_LENGTH = 1 << MINI_SECTOR_SHIFT;
const MINI_STREAM_CUTOFF = 4096;

const MAX_REGULAR_SECTOR = 0xffff_fffa;
const INVALID_SECTOR = 0xffff_fffb;
const DIFAT_SECTOR = 0xffff_fffc;
const FAT_SECTOR = 0xffff_fffd;
const END_OF_CHAIN = 0xffff_fffe;
const FREE_SECTOR = 0xffff_ffff;

const ROOT_STREAM_ID = 0;
const MAX_REGULAR_STREAM_ID = 0xffff_fffa;
const NO_STREAM = 0xffff_ffff;
const ROOT_NAME = "Root Entry";

const MAX_STREAM_SIZE = 128 * 1024 * 1024;

const OBJECT_TYPES: Readonly<Record<number, ObjectType>> = {
  0: "Unallocated",
  1: "Storage",
  2: "Stream",
  5: "Root",
};

type ObjectType = "Unallocated" | "Storage" | "Stream" | "Root";

interface Entry {
  name: string;
  type: ObjectType;
  red: boolean;
  left: number;
  right: number;
  child: number;
  start: number;
  size: number;
}

/** Container damage; never leaves this module, which reports a `Failure`. */
class ContainerError extends Error {}

function fail(message: string): never {
  throw new ContainerError(message);
}

/** Reading past the end of the input. */
const END_OF_INPUT = "failed to fill whole buffer";

function attempt<T>(action: () => T): Result<T> {
  try {
    return action();
  } catch (error) {
    if (error instanceof ContainerError) return new Failure(error.message);
    throw error;
  }
}

const hex = (value: number, width: number): string =>
  value.toString(16).toUpperCase().padStart(width, "0");

// What Rust's `{:?}` escapes as `\u{…}`: control, format, surrogate,
// private-use and unassigned characters, separators other than the space,
// and combining marks that would attach to the preceding character.
const UNPRINTABLE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}\p{Zl}\p{Zp}\p{Zs}\p{Grapheme_Extend}]/u;

/** Quotes a string the way Rust's `{:?}` does, for messages that name an entry. */
function quote(text: string): string {
  let quoted = '"';
  for (const character of text) {
    if (character === '"' || character === "\\") quoted += `\\${character}`;
    else if (character === "\0") quoted += "\\0";
    else if (character === "\t") quoted += "\\t";
    else if (character === "\r") quoted += "\\r";
    else if (character === "\n") quoted += "\\n";
    else if (character !== " " && UNPRINTABLE.test(character)) {
      quoted += `\\u{${character.codePointAt(0)!.toString(16)}}`;
    } else quoted += character;
  }
  return `${quoted}"`;
}

/**
 * Directory order: shorter names first, then case-insensitive code-point
 * order. Returns a negative, zero or positive number.
 */
function compareNames(first: string, second: string): number {
  if (first.length !== second.length) return first.length - second.length;
  const a = first.toUpperCase();
  const b = second.toUpperCase();
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const x = a.codePointAt(i)!;
    const y = b.codePointAt(j)!;
    if (x !== y) return x - y;
    i += x > 0xffff ? 2 : 1;
    j += y > 0xffff ? 2 : 1;
  }
  return a.length - i - (b.length - j);
}

export class CfbContainer implements Container {
  private miniStreamSectors: number[] | undefined;

  private constructor(
    private readonly bytes: Uint8Array,
    private readonly sectorLength: number,
    private readonly fat: readonly number[],
    private readonly miniFat: readonly number[],
    private readonly entries: readonly Entry[],
  ) {}

  static open(bytes: Uint8Array): Result<CfbContainer> {
    return attempt(() => CfbContainer.parse(bytes));
  }

  stream(path: string): Result<Uint8Array | undefined> {
    return attempt(() => {
      const names = path.split("/").filter((name) => name !== "");
      const entry = this.lookup(names);
      if (!entry) return undefined;
      if (entry.type !== "Stream") fail(`Not a stream: ${quote(`/${names.join("/")}`)}`);
      if (entry.size > MAX_STREAM_SIZE) {
        fail(`container stream exceeds the ${MAX_STREAM_SIZE / (1024 * 1024)} MiB safety limit`);
      }
      if (entry.size === 0) return new Uint8Array(0);
      return entry.size < MINI_STREAM_CUTOFF
        ? this.readMini(entry.start, entry.size)
        : this.readRegular(entry.start, entry.size);
    });
  }

  private static parse(bytes: Uint8Array): CfbContainer {
    const length = bytes.length;
    if (length < HEADER_LENGTH) fail(`Invalid CFB file (${length} bytes is too small)`);
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const u32 = (at: number): number => {
      if (at + 4 > length) fail(END_OF_INPUT);
      return view.getUint32(at, true);
    };

    // --- Header ---
    if (!hasSignature(bytes)) fail("Invalid CFB file (wrong magic number)");
    const versionNumber = view.getUint16(26, true);
    const byteOrderMark = view.getUint16(28, true);
    if (byteOrderMark !== BYTE_ORDER_MARK) {
      fail(
        `Invalid CFB byte order mark (expected 0x${hex(BYTE_ORDER_MARK, 4)}, found 0x${hex(byteOrderMark, 4)})`,
      );
    }
    if (versionNumber !== 3 && versionNumber !== 4) {
      fail(`CFB version ${versionNumber} is not supported`);
    }
    const expectedShift = versionNumber === 3 ? 9 : 12;
    const sectorShift = view.getUint16(30, true);
    if (sectorShift !== expectedShift) {
      fail(
        `Incorrect sector shift for CFB version ${versionNumber} (expected ${expectedShift}, found ${sectorShift})`,
      );
    }
    const miniSectorShift = view.getUint16(32, true);
    if (miniSectorShift !== MINI_SECTOR_SHIFT) {
      fail(`Incorrect mini sector shift (expected ${MINI_SECTOR_SHIFT}, found ${miniSectorShift})`);
    }
    const firstDirectorySector = view.getUint32(48, true);
    const miniStreamCutoff = view.getUint32(56, true);
    if (miniStreamCutoff !== MINI_STREAM_CUTOFF) {
      fail(
        `Incorrect mini stream cutoff (expected ${MINI_STREAM_CUTOFF}, found ${miniStreamCutoff})`,
      );
    }
    const firstMiniFatSector = view.getUint32(60, true);
    // Some writers use FREE_SECTOR to end the DIFAT chain.
    const firstDifatSector = view.getUint32(68, true);
    const difat: number[] = new Array<number>(HEADER_DIFAT_ENTRIES).fill(FREE_SECTOR);
    for (let index = 0; index < HEADER_DIFAT_ENTRIES; index += 1) {
      const next = view.getUint32(76 + index * 4, true);
      if (next === FREE_SECTOR) break;
      if (next > MAX_REGULAR_SECTOR) {
        fail(`Initial DIFAT array refers to invalid sector index 0x${hex(next, 8)}`);
      }
      difat[index] = next;
    }

    const sectorLength = 1 << sectorShift;
    if (length < sectorLength) {
      fail(`Invalid CFB file (length of ${length} < sector length of ${sectorLength})`);
    }
    // The header occupies the first sector; a trailing partial sector counts.
    const sectorCount = Math.floor((length + sectorLength - 1) / sectorLength) - 1;
    const perSector = sectorLength >>> 2;
    const sectorStart = (sector: number): number => (sector + 1) * sectorLength;

    // --- DIFAT: the sectors that hold the FAT ---
    const difatSectors: number[] = [];
    const seen = new Set<number>();
    let current = firstDifatSector;
    while (current !== END_OF_CHAIN && current !== FREE_SECTOR) {
      if (current > MAX_REGULAR_SECTOR) {
        fail(`DIFAT chain includes invalid sector index ${current}`);
      }
      if (current >= sectorCount) {
        fail(
          `DIFAT chain includes sector index ${current}, but sector count is only ${sectorCount}`,
        );
      }
      if (seen.has(current)) fail(`DIFAT chain includes duplicate sector index ${current}`);
      seen.add(current);
      difatSectors.push(current);
      const base = sectorStart(current);
      for (let index = 0; index < perSector - 1; index += 1) {
        const next = u32(base + index * 4);
        if (next !== FREE_SECTOR && next > MAX_REGULAR_SECTOR) {
          fail(`DIFAT refers to invalid sector index ${next}`);
        }
        difat.push(next);
      }
      current = u32(base + (perSector - 1) * 4);
    }
    while (difat[difat.length - 1] === FREE_SECTOR) difat.pop();

    // --- FAT ---
    const fat: number[] = [];
    for (const sector of difat) {
      if (sector >= sectorCount) {
        fail(`DIFAT refers to sector ${sector}, but sector count is only ${sectorCount}`);
      }
      const base = sectorStart(sector);
      for (let index = 0; index < perSector; index += 1) fat.push(u32(base + index * 4));
    }
    // Some writers pad the last FAT sector with zeros instead of free marks;
    // zeros beyond the sectors the file has cannot be links to sector 0.
    while (fat.length > sectorCount && fat[fat.length - 1] === 0) fat.pop();
    while (fat[fat.length - 1] === FREE_SECTOR) fat.pop();

    const malformedFat = (detail: string): never => fail(`Malformed FAT (${detail})`);
    if (fat.length > sectorCount) {
      malformedFat(`FAT has ${fat.length} entries, but file has only ${sectorCount} sectors`);
    }
    for (const sector of difatSectors) {
      if (sector >= fat.length) {
        malformedFat(`FAT has ${fat.length} entries, but DIFAT lists ${sector} as a DIFAT sector`);
      }
      fat[sector] = DIFAT_SECTOR;
    }
    for (const sector of difat) {
      if (sector >= fat.length) {
        malformedFat(`FAT has ${fat.length} entries, but DIFAT lists ${sector} as a FAT sector`);
      }
      fat[sector] = FAT_SECTOR;
    }
    const pointees = new Set<number>();
    for (const [from, to] of fat.entries()) {
      if (to <= MAX_REGULAR_SECTOR) {
        if (to >= fat.length) {
          malformedFat(`FAT has ${fat.length} entries, but sector ${from} points to ${to}`);
        }
        if (pointees.has(to)) malformedFat(`sector ${to} pointed to twice`);
        pointees.add(to);
      } else if (to === INVALID_SECTOR) {
        malformedFat(`0x${hex(to, 8)} is not a valid FAT entry`);
      }
    }

    // --- Directory ---
    const entries: Entry[] = [];
    const directorySectors = new Set<number>();
    current = firstDirectorySector;
    while (current !== END_OF_CHAIN) {
      if (current > MAX_REGULAR_SECTOR) {
        fail(`Directory chain includes invalid sector index ${current}`);
      }
      if (current >= sectorCount) {
        fail(
          `Directory chain includes sector index ${current}, but sector count is only ${sectorCount}`,
        );
      }
      if (directorySectors.has(current)) {
        fail(`Directory chain includes duplicate sector index ${current}`);
      }
      directorySectors.add(current);
      const base = sectorStart(current);
      for (let at = 0; at < sectorLength; at += DIRECTORY_ENTRY_LENGTH) {
        entries.push(readEntry(bytes, view, base + at, versionNumber));
      }
      current = nextSector(fat, current);
    }
    validateDirectory(entries);

    // --- MiniFAT ---
    const miniFat: number[] = [];
    for (const sector of chain(fat, firstMiniFatSector)) {
      const base = sectorStart(sector);
      for (let index = 0; index < perSector; index += 1) miniFat.push(u32(base + index * 4));
    }
    while (miniFat[miniFat.length - 1] === FREE_SECTOR) miniFat.pop();
    // The mini stream bounds the MiniFAT; entries beyond it are dropped.
    const miniSectorCount = Math.floor(entries[ROOT_STREAM_ID]!.size / MINI_SECTOR_LENGTH);
    if (miniSectorCount < miniFat.length) miniFat.length = miniSectorCount;
    const miniPointees = new Set<number>();
    for (const [from, to] of miniFat.entries()) {
      if (to > MAX_REGULAR_SECTOR) continue;
      if (to >= miniFat.length) {
        fail(
          `Malformed MiniFAT (MiniFAT has ${miniFat.length} entries, but mini sector ${from} points to ${to})`,
        );
      }
      if (miniPointees.has(to)) fail(`Malformed MiniFAT (mini sector ${to} pointed to twice)`);
      miniPointees.add(to);
    }

    return new CfbContainer(bytes, sectorLength, fat, miniFat, entries);
  }

  /** Walks the name chain down the directory's sibling search trees. */
  private lookup(names: readonly string[]): Entry | undefined {
    let entry = this.entries[ROOT_STREAM_ID]!;
    for (const name of names) {
      let id = entry.child;
      for (;;) {
        if (id === NO_STREAM) return undefined;
        entry = this.entries[id]!;
        const order = compareNames(name, entry.name);
        if (order === 0) break;
        id = order < 0 ? entry.left : entry.right;
      }
    }
    return entry;
  }

  private readRegular(start: number, size: number): Uint8Array {
    const sectors = chain(this.fat, start);
    const result = new Uint8Array(size);
    for (let written = 0, index = 0; written < size; index += 1) {
      const sector = sectors[index];
      if (sector === undefined) fail(END_OF_INPUT);
      written += this.copy(
        result,
        written,
        (sector + 1) * this.sectorLength,
        Math.min(this.sectorLength, size - written),
      );
    }
    return result;
  }

  private readMini(start: number, size: number): Uint8Array {
    const miniSectors = miniChain(this.miniFat, start);
    const perSector = this.sectorLength / MINI_SECTOR_LENGTH;
    const result = new Uint8Array(size);
    for (let written = 0, index = 0; written < size; index += 1) {
      const miniSector = miniSectors[index];
      if (miniSector === undefined) fail(END_OF_INPUT);
      // The mini stream is the root entry's own stream: every stream below
      // the cutoff is stored in its 64-byte mini sectors.
      this.miniStreamSectors ??= chain(this.fat, this.entries[ROOT_STREAM_ID]!.start);
      const sector = this.miniStreamSectors[Math.floor(miniSector / perSector)];
      if (sector === undefined) fail("invalid sector id");
      written += this.copy(
        result,
        written,
        (sector + 1) * this.sectorLength + (miniSector % perSector) * MINI_SECTOR_LENGTH,
        Math.min(MINI_SECTOR_LENGTH, size - written),
      );
    }
    return result;
  }

  private copy(target: Uint8Array, at: number, from: number, length: number): number {
    if (from + length > this.bytes.length) fail(END_OF_INPUT);
    target.set(this.bytes.subarray(from, from + length), at);
    return length;
  }
}

/** The sector a FAT entry links to. */
function nextSector(fat: readonly number[], sector: number): number {
  if (sector >= fat.length) {
    fail(`Found reference to sector ${sector}, but FAT has only ${fat.length} entries`);
  }
  const next = fat[sector]!;
  if (next !== END_OF_CHAIN && (next > MAX_REGULAR_SECTOR || next >= fat.length)) {
    fail(`next_id (${next}) is invalid`);
  }
  return next;
}

/**
 * Lists the sectors of a chain. The FAT was validated to point at no sector
 * twice, so the only loop a chain can close is back to its own start.
 */
function chain(fat: readonly number[], start: number): number[] {
  const sectors: number[] = [];
  let current = start;
  while (current !== END_OF_CHAIN) {
    sectors.push(current);
    current = nextSector(fat, current);
    if (current === start) fail(`Chain contained duplicate sector id ${current}`);
  }
  return sectors;
}

function miniChain(miniFat: readonly number[], start: number): number[] {
  const sectors: number[] = [];
  let current = start;
  while (current !== END_OF_CHAIN) {
    sectors.push(current);
    if (current >= miniFat.length) {
      fail(
        `Found reference to mini sector ${current}, but MiniFAT has only ${miniFat.length} entries`,
      );
    }
    const next = miniFat[current]!;
    if (next !== END_OF_CHAIN && (next > MAX_REGULAR_SECTOR || next >= miniFat.length)) {
      fail(`next_id (${next}) is invalid`);
    }
    current = next;
    if (current === start) fail(`Minichain contained duplicate sector id ${current}`);
  }
  return sectors;
}

function readEntry(bytes: Uint8Array, view: DataView, at: number, version: number): Entry {
  const malformed = (detail: string): never => fail(`Malformed directory entry (${detail})`);
  // Fields are checked in stored order, so a cut-off entry reports the end
  // of input only once the fields before it have passed.
  const need = (end: number): void => {
    if (at + end > bytes.length) fail(END_OF_INPUT);
  };

  need(66);
  const nameLength = view.getUint16(at + 64, true);
  if (nameLength > 64) malformed(`name length too large: ${nameLength}`);
  if (nameLength % 2 !== 0) malformed(`odd name length: ${nameLength}`);
  // The length counts bytes, terminator included.
  const units = nameLength > 0 ? nameLength / 2 - 1 : 0;
  let name = "";
  for (let index = 0; index < units; index += 1) {
    name += String.fromCharCode(view.getUint16(at + index * 2, true));
  }
  if (!isWellFormed(name)) malformed("name not valid UTF-16");

  need(67);
  const typeByte = view.getUint8(at + 66);
  const type = OBJECT_TYPES[typeByte] ?? malformed(`invalid object type: ${typeByte}`);
  if (type === "Root") {
    // Some writers do not name the root entry as the specification requires.
    name = ROOT_NAME;
  } else {
    for (const character of ["/", "\\", ":", "!"]) {
      if (name.includes(character)) fail(`Object name cannot contain ${character} character`);
    }
  }

  need(68);
  const color = view.getUint8(at + 67);
  if (color > 1) malformed(`invalid color: ${color}`);
  need(72);
  const left = view.getUint32(at + 68, true);
  if (left !== NO_STREAM && left > MAX_REGULAR_STREAM_ID) {
    malformed(`invalid left sibling: ${left}`);
  }
  need(76);
  const right = view.getUint32(at + 72, true);
  if (right !== NO_STREAM && right > MAX_REGULAR_STREAM_ID) {
    malformed(`invalid right sibling: ${right}`);
  }
  need(80);
  const child = view.getUint32(at + 76, true);
  if (child !== NO_STREAM) {
    if (type === "Stream") malformed(`non-empty stream child: ${child}`);
    if (child > MAX_REGULAR_STREAM_ID) malformed(`invalid child: ${child}`);
  }

  need(DIRECTORY_ENTRY_LENGTH);
  // A storage has no stream; writers leave garbage in these fields. Version
  // 3 files likewise leave garbage in the high half of the length.
  const storage = type === "Storage";
  const high = version === 3 ? 0 : view.getUint32(at + 124, true);
  return {
    name,
    type,
    red: color === 0,
    left,
    right,
    child,
    start: storage ? 0 : view.getUint32(at + 116, true),
    size: storage ? 0 : high * 0x1_0000_0000 + view.getUint32(at + 120, true),
  };
}

/** Whether every surrogate in the string is half of a pair. */
function isWellFormed(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const unit = text.charCodeAt(index);
    if (unit < 0xd800 || unit > 0xdfff) continue;
    const next = text.charCodeAt(index + 1);
    if (unit > 0xdbff || !(next >= 0xdc00 && next <= 0xdfff)) return false;
    index += 1;
  }
  return true;
}

/**
 * Checks the directory tree from the root: every reachable entry is visited
 * once, is of a type its position allows, links only to entries that exist,
 * and sorts between its siblings.
 */
function validateDirectory(entries: readonly Entry[]): void {
  const malformed = (detail: string): never => fail(`Malformed directory (${detail})`);
  const root = entries[ROOT_STREAM_ID];
  if (!root) return malformed("root entry is missing");
  if (root.size % MINI_SECTOR_LENGTH !== 0) {
    malformed(`root stream len is ${root.size}, but should be multiple of ${MINI_SECTOR_LENGTH}`);
  }
  const visited = new Set<number>();
  const pending = [ROOT_STREAM_ID];
  while (pending.length > 0) {
    const id = pending.pop()!;
    if (visited.has(id)) malformed("loop in tree");
    visited.add(id);
    const entry = entries[id]!;
    if (id === ROOT_STREAM_ID) {
      if (entry.type !== "Root") malformed(`root entry has object type ${entry.type}`);
    } else if (entry.type !== "Storage" && entry.type !== "Stream") {
      malformed(`non-root entry with object type ${entry.type}`);
    }
    if (entry.left !== NO_STREAM) {
      const sibling = entries[entry.left];
      if (!sibling) {
        return malformed(
          `left sibling index is ${entry.left}, but directory entry count is ${entries.length}`,
        );
      }
      if (compareNames(sibling.name, entry.name) >= 0) {
        malformed(`name ordering, ${quote(entry.name)} vs ${quote(sibling.name)}`);
      }
      pending.push(entry.left);
    }
    if (entry.right !== NO_STREAM) {
      const sibling = entries[entry.right];
      if (!sibling) {
        return malformed(
          `right sibling index is ${entry.right}, but directory entry count is ${entries.length}`,
        );
      }
      if (compareNames(entry.name, sibling.name) >= 0) {
        malformed(`name ordering, ${quote(entry.name)} vs ${quote(sibling.name)}`);
      }
      pending.push(entry.right);
    }
    if (entry.child !== NO_STREAM) {
      if (entry.child >= entries.length) {
        malformed(
          `child index is ${entry.child}, but directory entry count is ${entries.length}`,
        );
      }
      pending.push(entry.child);
    }
  }
}
