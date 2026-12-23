// The character library's catalog and its packages, each read in place with its overlay directory (character-package.ts).
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { BridgeFailure } from '../common/bridge.ts';
import { i18n } from '../common/i18n.ts';
import { catalogDocumentFromObject, ConfigError } from '../common/config.ts';
import { isObject, parseJson } from '../common/json.ts';
import { CharacterPackage, forgetPackages } from './character-package.ts';

export interface CatalogEntry {
  id: string;
  version: string;
  /** The package file, relative to the library: `packages/<id>/<version>[-N].acchar`. */
  package: string;
}

interface CatalogDocument {
  root: string;
  entries: CatalogEntry[];
  defaultCharacter: string | null;
  /** Every publication counts it up by 1. */
  revision: number;
}

interface CharacterDefinition { package: CharacterPackage; json: Record<string, unknown> }

export function readEntryJson(pkg: CharacterPackage, name: string): Record<string, unknown> {
  const doc = parseJson(pkg.read(name).toString('utf8'));
  if (!isObject(doc)) throw new BridgeFailure('invalid_package', i18n.t('appMain:catalog.invalidJson'));
  return doc;
}

export function readCatalogDocument(catalogPath: string): CatalogDocument {
  const raw = parseJson(readFileSync(catalogPath, 'utf8'));
  if (raw === null) throw new ConfigError(i18n.t('appMain:catalog.invalidJson'));
  const { entries, defaultCharacter } = catalogDocumentFromObject(raw), root = resolve(dirname(catalogPath));
  forgetPackages(root, new Set(entries.map((e) => join(root, ...e.package.split('/')))));
  return { root, entries, defaultCharacter, revision: Number((raw as { revision?: unknown }).revision ?? 0) };
}

/** One catalog entry's package with its overlay `user/<id>/<version>`, which need not exist, and its `character.json`. */
export function readCatalogEntry(root: string, entry: CatalogEntry): CharacterDefinition {
  const pkg = CharacterPackage.open(join(root, ...entry.package.split('/')), join(root, 'user', entry.id, entry.version));
  return { package: pkg, json: readEntryJson(pkg, 'character.json') };
}

/** `readCatalogEntry` of `id`; null when the catalog has no such character. */
export function loadCatalogCharacter(catalogPath: string, id: string): CharacterDefinition | null {
  const doc = readCatalogDocument(catalogPath), entry = doc.entries.find((e) => e.id === id);
  return entry === undefined ? null : readCatalogEntry(doc.root, entry);
}
