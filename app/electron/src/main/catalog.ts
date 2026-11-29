// Shared character library catalog and package definition loader with path-containment helpers.
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { isPackagePath } from '../common/character.ts';
import { CatalogError, ConfigError, parseCatalogDocument } from '../common/config.ts';
import { isObject } from '../common/json.ts';

export interface CatalogEntry {
  id: string;
  definition: string;
}

export interface CatalogDocument {
  root: string;
  entries: CatalogEntry[];
  defaultCharacter: string | null;
}

export interface CharacterDefinition {
  id: string;
  definition: string;
  file: string;
  pkgDir: string;
  text: string;
  json: Record<string, unknown>;
}

export interface LoadDefinitionOptions {
  /** Resolve symlinks and require realpath containment under `realpathSync(root)`. */
  realpath?: boolean;
  /** Reject any symlink segment along `entry.definition` under `realpathSync(root)`. */
  strictSymlinks?: boolean;
  onEscape?: () => Error;
  onNonObject?: () => Error;
  onSyntaxError?: () => Error;
}

/** `base`/`file` when it resolves lexically inside `base`; throws `onEscape()` otherwise. */
export function containedPath(
  base: string,
  file: string,
  onEscape: () => Error = () => new CatalogError('missing_or_escaping_file'),
): string {
  const root = resolve(base);
  const path = resolve(root, file);
  if (!path.startsWith(root + sep)) throw onEscape();
  return path;
}

/** `base`/`file` resolved through `realpathSync` when it stays under `realpathSync(base)`; throws `onEscape()` otherwise. */
export function containedRealPath(
  base: string,
  file: string,
  onEscape: () => Error = () => new CatalogError('missing_or_escaping_file'),
): string {
  const root = realpathSync(base);
  const real = realpathSync(resolve(root, file));
  if (!real.startsWith(root + sep)) throw onEscape();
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

/** Parses `text` as a JSON object; throws `onSyntaxError()` on invalid JSON and `onNonObject()` when not an object. */
export function parseJsonObject(
  text: string,
  onNonObject: () => Error = () => new ConfigError('JSON 无效'),
  onSyntaxError: () => Error = () => new ConfigError('JSON 无效'),
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw onSyntaxError();
  }
  if (!isObject(parsed)) throw onNonObject();
  return parsed;
}

/** Reads and parses `file` as a JSON object. */
export function readJsonObject(file: string, onNonObject?: () => Error, onSyntaxError?: () => Error): Record<string, unknown> {
  return parseJsonObject(readFileSync(file, 'utf8'), onNonObject, onSyntaxError);
}

/** Reads and validates a library catalog document and its resolved root directory. */
export function readCatalogDocument(catalogPath: string): CatalogDocument {
  const doc = parseCatalogDocument(readFileSync(catalogPath, 'utf8'));
  return { root: resolve(dirname(catalogPath)), ...doc };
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
  const text = readFileSync(file, 'utf8');
  const json = parseJsonObject(text, options.onNonObject, options.onSyntaxError);
  return { id: entry.id, definition: entry.definition, file, pkgDir: dirname(file), text, json };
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
