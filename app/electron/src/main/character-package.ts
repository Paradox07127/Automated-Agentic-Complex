// An installed character package read in place (characters/packaging/container.py): a zip of stored entries, read at the data
// offset its central directory gives. The library's overlay directory (`user/<id>/<version>/`) holds files that take the place
// of the entries of the same name.
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

const MAX_NAME = 120;
const MAX_CD_BYTES = 16 * 1024 * 1024;
const MAX_ENTRY_BYTES = 64 * 1024 * 1024;
const SEGMENT = /^[A-Za-z0-9._-]+$/;
const EOCD = 0x06054b50, CENTRAL = 0x02014b50, LOCAL = 0x04034b50;
const EOCD_SIZE = 22, CENTRAL_SIZE = 46, LOCAL_SIZE = 30;
/** The sizes and offsets a zip64 file puts in its zip64 records instead. */
const ZIP64 = 0xffffffff;

/** container.py `name_ok`: `/`-separated segments of `[A-Za-z0-9._-]`, none of them `.` or `..`, at most 120 characters. */
export function entryNameOk(name: string): boolean {
  return name.length <= MAX_NAME && name.split('/').every((s) => SEGMENT.test(s) && s !== '.' && s !== '..');
}

/** `header`: the local header's offset; `offset`: the data's, from the central directory's name and extra lengths. */
interface Entry { header: number; offset: number; size: number }

/** `length` bytes of `fd` from `position`; throws when the file ends first. */
function readAt(fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  for (let done = 0; done < length;) {
    const n = readSync(fd, buffer, done, length - done, position + done);
    if (n === 0) throw new Error('package ends early');
    done += n;
  }
  return buffer;
}

function readIndex(fd: number, fileSize: number): Map<string, Entry> {
  if (fileSize < EOCD_SIZE) throw new Error('not a zip file');
  const start = Math.max(0, fileSize - EOCD_SIZE - 0xffff);
  const tail = readAt(fd, start, fileSize - start);
  let at = tail.length - EOCD_SIZE;
  while (at >= 0 && !(tail.readUInt32LE(at) === EOCD && at + EOCD_SIZE + tail.readUInt16LE(at + 20) === tail.length)) at -= 1;
  if (at < 0) throw new Error('no end of central directory');
  const count = tail.readUInt16LE(at + 10), cdSize = tail.readUInt32LE(at + 12), cdOffset = tail.readUInt32LE(at + 16);
  if (tail.readUInt16LE(at + 4) !== 0 || tail.readUInt16LE(at + 6) !== 0 || tail.readUInt16LE(at + 8) !== count) {
    throw new Error('multi-disk zip');
  }
  if (count === 0xffff || cdSize === ZIP64 || cdOffset === ZIP64) throw new Error('zip64 is not a package');
  if (cdSize > MAX_CD_BYTES) throw new Error('central directory too large');
  if (cdOffset + cdSize > start + at) throw new Error('central directory runs past its end');
  const cd = readAt(fd, cdOffset, cdSize);
  const index = new Map<string, Entry>();
  for (let p = 0, i = 0; i < count; i += 1) {
    if (p + CENTRAL_SIZE > cd.length || cd.readUInt32LE(p) !== CENTRAL) throw new Error('broken central directory');
    const flags = cd.readUInt16LE(p + 8), method = cd.readUInt16LE(p + 10);
    const packed = cd.readUInt32LE(p + 20), size = cd.readUInt32LE(p + 24), header = cd.readUInt32LE(p + 42);
    const nameLength = cd.readUInt16LE(p + 28), extraLength = cd.readUInt16LE(p + 30), nameEnd = p + CENTRAL_SIZE + nameLength;
    if (nameEnd > cd.length) throw new Error('broken central directory');
    const name = cd.toString('utf8', p + CENTRAL_SIZE, nameEnd);
    p = nameEnd + extraLength + cd.readUInt16LE(p + 32);
    if (name.endsWith('/')) continue;
    if (!entryNameOk(name)) throw new Error(`entry name not allowed: ${name}`);
    if (method !== 0 || (flags & 1) !== 0 || packed !== size) throw new Error(`entry is compressed or encrypted: ${name}`);
    if (size === ZIP64 || header === ZIP64) throw new Error(`zip64 is not a package: ${name}`);
    if (index.has(name)) throw new Error(`duplicate entry: ${name}`);
    const offset = header + LOCAL_SIZE + nameLength + extraLength;
    if (offset + size > fileSize) throw new Error(`entry runs past the end of the file: ${name}`);
    index.set(name, { header, offset, size });
  }
  return index;
}

/** Indexes by package path, with the file identity they were read from: a package file is replaced under a new name, not
 *  rewritten, so a reader that opens it again reads only its stat. */
const indexes = new Map<string, { stamp: string; index: Map<string, Entry> }>();

/** Drops the indexes of the package files under `root` that `kept` does not name: those removed or replaced. */
export function forgetPackages(root: string, kept: ReadonlySet<string>): void {
  const under = root.endsWith(sep) ? root : root + sep;
  for (const path of indexes.keys()) if (path.startsWith(under) && !kept.has(path)) indexes.delete(path);
}

export class CharacterPackage {
  readonly path: string;
  readonly overlay: string | null;
  private readonly index: Map<string, Entry>;

  private constructor(path: string, overlay: string | null, index: Map<string, Entry>) {
    this.path = path;
    this.overlay = overlay;
    this.index = index;
  }

  /** The package file at `path`, `overlay` (which need not exist) its overlay directory; throws for a file that is no
   *  package. */
  static open(path: string, overlay: string | null = null): CharacterPackage {
    const fd = openSync(path, 'r');
    try {
      const st = fstatSync(fd, { bigint: true });
      const stamp = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
      let found = indexes.get(path);
      if (found?.stamp !== stamp) {
        found = { stamp, index: readIndex(fd, Number(st.size)) };
        indexes.set(path, found);
      }
      return new CharacterPackage(path, overlay, found.index);
    } finally {
      closeSync(fd);
    }
  }

  /** The overlay's file of entry `name` and its size, or null. */
  private changed(name: string): { file: string; size: number } | null {
    if (this.overlay === null) return null;
    const file = join(this.overlay, ...name.split('/')), st = statSync(file, { throwIfNoEntry: false });
    return st?.isFile() ? { file, size: st.size } : null;
  }

  /** Whether entry `name` is in the overlay or the package; false for a name the rule refuses. */
  has(name: string): boolean {
    return entryNameOk(name) && (this.index.has(name) || this.changed(name) !== null);
  }

  /** Entry `name`'s bytes: the overlay's file when it has one, else the package's. */
  read(name: string): Buffer {
    if (!entryNameOk(name)) throw new Error(`entry name not allowed: ${name}`);
    const changed = this.changed(name), entry = this.index.get(name);
    if (((changed ?? entry)?.size ?? 0) > MAX_ENTRY_BYTES) throw new Error(`entry too large: ${name}`);
    if (changed) return readFileSync(changed.file);
    if (entry === undefined) throw new Error(`missing entry: ${name}`);
    const fd = openSync(this.path, 'r');
    try {
      const local = readAt(fd, entry.header, entry.offset - entry.header);
      if (local.length < LOCAL_SIZE || local.readUInt32LE(0) !== LOCAL
        || entry.header + LOCAL_SIZE + local.readUInt16LE(26) + local.readUInt16LE(28) !== entry.offset) {
        throw new Error(`broken local header: ${name}`);
      }
      return readAt(fd, entry.offset, entry.size);
    } finally {
      closeSync(fd);
    }
  }

  /** The overlay directory; null while there is none. */
  get overlayDir(): string | null {
    return this.overlay !== null && statSync(this.overlay, { throwIfNoEntry: false })?.isDirectory() ? this.overlay : null;
  }

  /** The bytes of every entry, an overlay file in place of the package's entry of its name. */
  bytes(): number {
    let total = 0;
    for (const entry of this.index.values()) total += entry.size;
    const dir = this.overlayDir;
    for (const e of dir === null ? [] : readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (!e.isFile()) continue;
      const file = join(e.parentPath, e.name), st = statSync(file, { throwIfNoEntry: false });
      if (st) total += st.size - (this.index.get(relative(dir!, file).split(sep).join('/'))?.size ?? 0);
    }
    return total;
  }
}
