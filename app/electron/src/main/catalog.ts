// Shared character library catalog and package definition loader with path-containment helpers.
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { isPackagePath } from '../common/character.ts';
import { catalogDocumentFromObject, CatalogError, ConfigError } from '../common/config.ts';
import { isObject } from '../common/json.ts';

export interface DefinitionReference {
  file: string;
  sha256: string;
  byte_count: number;
}

export interface CatalogEntry {
  id: string;
  definition: string;
  definitionRef?: DefinitionReference;
}

export interface CatalogDocument {
  root: string;
  revision: string | null;
  entries: CatalogEntry[];
  defaultCharacter: string | null;
}

export interface CharacterDefinition {
  pkgDir: string;
  json: Record<string, unknown>;
}

export interface LoadDefinitionOptions {
  /** Resolve symlinks and require realpath containment under `realpathSync(root)`. */
  realpath?: boolean;
  /** Reject any symlink segment along `entry.definition` under `realpathSync(root)`. */
  strictSymlinks?: boolean;
  onEscape?: () => Error;
  onNonObject?: () => Error;
}

/** `base`/`file` when it resolves lexically inside `base`; throws `onEscape()` otherwise. */
export function containedPath(
  base: string,
  file: string,
  onEscape: () => Error = () => new CatalogError('missing_or_escaping_file'),
): string {
  const root = resolve(base);
  const path = resolve(root, file);
  if (!inside(root, path)) throw onEscape();
  return path;
}

/** `path` is below `root`, not `root` itself. */
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && !isAbsolute(rel) && rel.split(sep)[0] !== '..';
}

/** `base`/`file` resolved through `realpathSync` when it stays under `realpathSync(base)`; throws `onEscape()` otherwise. */
export function containedRealPath(
  base: string,
  file: string,
  onEscape: () => Error = () => new CatalogError('missing_or_escaping_file'),
): string {
  const root = realpathSync(base);
  const real = realpathSync(resolve(root, file));
  if (!inside(root, real)) throw onEscape();
  return real;
}

/** `file` under `root` as a relative package path with no symbolic link on any segment; throws otherwise. */
export function containedPackagePath(root: string, file: string): string {
  if (!isPackagePath(file)) throw new Error('escaping_or_executable_path');
  let path = root;
  for (const part of file.split('/')) {
    path = join(path, part);
    if (lstatSync(path).isSymbolicLink()) throw new Error('runtime_symlink');
  }
  return path;
}

/** Whether a missing or unreadable definition belongs to the exact generation the product may recover. */
export function ownedDefinition(root: string, entry: CatalogEntry): boolean {
  const parts = entry.definition.split('/');
  if (!/^[a-z0-9_]+$/.test(entry.id) || parts.length !== 4 || parts[0] !== 'packages' || parts[1] !== entry.id ||
      !/^\d+\.\d+\.\d+(?:-[0-9a-f]{12})?$/.test(parts[2]!) || parts[3] !== 'character.json') return false;
  let path = root;
  for (const part of parts.slice(0, -1)) {
    path = join(path, part);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat !== undefined && !stat.isDirectory()) return false;
  }
  return true;
}

/** Parses `text` as a JSON object; throws ConfigError on invalid JSON and `onNonObject()` when not an object. */
export function parseJsonObject(
  text: string,
  onNonObject: () => Error = () => new ConfigError('JSON 无效'),
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ConfigError('JSON 无效');
  }
  if (!isObject(parsed)) throw onNonObject();
  return parsed;
}

/** Reads and parses `file` as a JSON object. */
export function readJsonObject(file: string, onNonObject?: () => Error): Record<string, unknown> {
  return parseJsonObject(readFileSync(file, 'utf8'), onNonObject);
}

/** Reads and validates a library catalog document and its resolved root directory. */
export function readCatalogDocument(catalogPath: string): CatalogDocument {
  const raw = readJsonObject(catalogPath, () => new CatalogError('unsupported_catalog_schema'));
  const { entries, defaultCharacter } = catalogDocumentFromObject(raw);
  // The catalog parser has validated the row order and definition paths.
  const rows = raw.characters as { definition: Record<string, unknown> }[];
  const projected = entries.map((entry, i) => {
    const { sha256, byte_count } = rows[i]!.definition;
    if (typeof sha256 !== 'string' || sha256.length !== 64 || !/^[0-9a-f]{64}$/.test(sha256)
      || typeof byte_count !== 'number' || !Number.isSafeInteger(byte_count) || byte_count < 0) return entry;
    return { ...entry, definitionRef: { file: entry.definition, sha256, byte_count } };
  });
  return { root: resolve(dirname(catalogPath)), revision: typeof raw.revision === 'string' ? raw.revision : null,
    entries: projected, defaultCharacter };
}

/** Checks the revision and the target's published definition or absence in the same catalog read. */
export function matchesCatalogPublication(catalog: string, revision: string, id: string,
  expected: DefinitionReference | null): boolean {
  try {
    const doc = readCatalogDocument(catalog);
    if (doc.revision !== revision) return false;
    const entry = doc.entries.find((row) => row.id === id);
    if (expected === null) return entry === undefined;
    const definition = entry?.definitionRef;
    return definition !== undefined && definition.file === expected.file && definition.sha256 === expected.sha256
      && definition.byte_count === expected.byte_count;
  } catch {
    return false;
  }
}

/** Reads one catalog entry's definition file after applying the requested path-containment check. */
export function readCatalogEntry(
  root: string,
  entry: CatalogEntry,
  options: LoadDefinitionOptions = {},
): CharacterDefinition {
  const onEscape = options.onEscape ?? (() => new CatalogError('missing_or_escaping_file'));
  let file: string;
  if (options.strictSymlinks) {
    file = containedPackagePath(realpathSync(root), entry.definition);
  } else if (options.realpath) {
    file = containedRealPath(root, entry.definition, onEscape);
  } else {
    file = containedPath(root, entry.definition, onEscape);
    if (!existsSync(file)) throw onEscape();
  }
  return { pkgDir: dirname(file), json: readJsonObject(file, options.onNonObject) };
}

/** Finds `id` in `catalogPath` and reads its definition; returns null when the id is not in the catalog. */
export function loadCatalogCharacter(
  catalogPath: string,
  id: string,
  options: LoadDefinitionOptions = {},
): CharacterDefinition | null {
  const doc = readCatalogDocument(catalogPath);
  const entry = doc.entries.find((e) => e.id === id);
  return entry === undefined ? null : readCatalogEntry(doc.root, entry, options);
}
