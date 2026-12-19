// Character package files and v2 libraries for the tests, written as characters/packaging/container.py writes them: a zip of
// stored entries in name order, each entry's data on a 16-byte boundary by padding in a 0xD935 extra field.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { crc32 } from 'node:zlib';

/** An entry's content: bytes, text, or a JSON value. */
export type EntryContent = Buffer | string | Record<string, unknown> | unknown[];

const bytesOf = (c: EntryContent): Buffer => (Buffer.isBuffer(c) ? c : Buffer.from(typeof c === 'string' ? c : JSON.stringify(c)));

/** The package file's bytes of `entries` (entry name → content). */
export function packageBytes(entries: Record<string, EntryContent>): Buffer {
  const parts: Buffer[] = [], central: Buffer[] = [];
  let at = 0;
  for (const name of Object.keys(entries).sort()) {
    const data = bytesOf(entries[name]!), raw = Buffer.from(name), crc = crc32(data);
    const pad = (16 - ((at + 30 + raw.length + 6) % 16)) % 16;
    const extra = Buffer.alloc(6 + pad);
    extra.writeUInt16LE(0xd935, 0);
    extra.writeUInt16LE(2 + pad, 2);
    extra.writeUInt16LE(16, 4);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(0x21, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(raw.length, 26);
    local.writeUInt16LE(extra.length, 28);
    const head = Buffer.alloc(46);
    head.writeUInt32LE(0x02014b50, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(20, 6);
    head.writeUInt16LE(0x800, 8);
    head.writeUInt16LE(0x21, 14);
    head.writeUInt32LE(crc, 16);
    head.writeUInt32LE(data.length, 20);
    head.writeUInt32LE(data.length, 24);
    head.writeUInt16LE(raw.length, 28);
    head.writeUInt16LE(extra.length, 30);
    head.writeUInt32LE(at, 42);
    central.push(head, Buffer.concat([raw, extra]));
    parts.push(local, raw, extra, data);
    at += 30 + raw.length + extra.length + data.length;
  }
  const cd = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(central.length / 2, 8);
  end.writeUInt16LE(central.length / 2, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, cd, end]);
}

/** Writes the package file `file` of `entries`. */
export function writePackage(file: string, entries: Record<string, EntryContent>): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, packageBytes(entries));
}

export interface LibraryCharacter {
  id: string;
  /** Default: `character.json`'s `version`, else 1.0.0. */
  version?: string;
  entries: Record<string, EntryContent>;
  /** Files of the overlay `user/<id>/<version>/`. */
  overlay?: Record<string, EntryContent>;
}

/** The library entry `{id, version, package}` of `c`, its package file and overlay written under `library`. */
export function writeCharacter(library: string, c: LibraryCharacter): { id: string; version: string; package: string } {
  const definition = c.entries['character.json'];
  const named = definition !== undefined && !Buffer.isBuffer(definition) && typeof definition === 'object' && !Array.isArray(definition)
    ? (definition as Record<string, unknown>).version : undefined;
  const version = c.version ?? (typeof named === 'string' ? named : '1.0.0');
  const pkg = `packages/${c.id}/${version}.acchar`;
  writePackage(join(library, pkg), c.entries);
  for (const [name, content] of Object.entries(c.overlay ?? {})) {
    const file = join(library, 'user', c.id, version, ...name.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytesOf(content));
  }
  return { id: c.id, version, package: pkg };
}

/** A v2 library at `library` of `characters`; returns its `current.json`. */
export function writeLibrary(library: string, characters: LibraryCharacter[], fields: Record<string, unknown> = {}): string {
  const rows = characters.map((c) => writeCharacter(library, c));
  const catalog = join(library, 'current.json');
  writeFileSync(catalog, JSON.stringify({ schema: 'endfield-character-library/v2', revision: 1, characters: rows, ...fields }));
  return catalog;
}
