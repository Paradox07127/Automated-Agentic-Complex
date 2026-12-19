// Shared character library catalog and package definition loader: each catalog entry is one package file read in place with
// its overlay directory (character-package.ts).
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { i18n } from '../common/i18n.ts';
import { catalogDocumentFromObject, CatalogError, ConfigError } from '../common/config.ts';
import { isObject } from '../common/json.ts';
import { CharacterPackage, MAX_JSON_ENTRY_BYTES } from './character-package.ts';

export interface CatalogEntry {
  id: string;
  version: string;
  /** The package file, relative to the library: `packages/<id>/<version>[-N].acchar`. */
  package: string;
}

export interface CatalogDocument {
  root: string;
  entries: CatalogEntry[];
  defaultCharacter: string | null;
  /** The catalog's revision; every publication counts it up by 1. */
  revision: number;
}

export interface CharacterDefinition {
  package: CharacterPackage;
  json: Record<string, unknown>;
}

interface LoadDefinitionOptions {
  onNonObject?: () => Error;
}

/** Parses `text` as a JSON object; throws ConfigError on invalid JSON and `onNonObject()` when not an object. */
export function parseJsonObject(
  text: string,
  onNonObject: () => Error = () => new ConfigError(i18n.t('appMain:catalog.invalidJson')),
): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new ConfigError(i18n.t('appMain:catalog.invalidJson'));
  }
  if (!isObject(parsed)) throw onNonObject();
  return parsed;
}

/** Reads and parses `file` as a JSON object. */
function readJsonObject(file: string, onNonObject?: () => Error): Record<string, unknown> {
  return parseJsonObject(readFileSync(file, 'utf8'), onNonObject);
}

/** Reads and parses package entry `name` as a JSON object. */
export function readEntryJson(pkg: CharacterPackage, name: string, onNonObject?: () => Error): Record<string, unknown> {
  return parseJsonObject(pkg.read(name, MAX_JSON_ENTRY_BYTES).toString('utf8'), onNonObject);
}

/** Reads and validates a library catalog document and its resolved root directory. */
export function readCatalogDocument(catalogPath: string): CatalogDocument {
  const raw = readJsonObject(catalogPath, () => new CatalogError('unsupported_catalog_schema'));
  const { entries, defaultCharacter } = catalogDocumentFromObject(raw);
  return { root: resolve(dirname(catalogPath)), entries, defaultCharacter,
    revision: Number.isInteger(raw.revision) ? raw.revision as number : 0 };
}

/** The package file of `entry` in the library at `root`. */
function packageFile(root: string, entry: CatalogEntry): string {
  return join(root, ...entry.package.split('/'));
}

/** The overlay directory of `entry` in the library at `root`, `user/<id>/<version>`; it need not exist. */
function overlayDir(root: string, entry: CatalogEntry): string {
  return join(root, 'user', entry.id, entry.version);
}

/** Opens one catalog entry's package with its overlay and reads its `character.json`. */
export function readCatalogEntry(root: string, entry: CatalogEntry, options: LoadDefinitionOptions = {}): CharacterDefinition {
  const pkg = CharacterPackage.open(packageFile(root, entry), overlayDir(root, entry));
  return { package: pkg, json: readEntryJson(pkg, 'character.json', options.onNonObject) };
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
