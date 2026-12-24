// The character library's catalog.
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { i18n } from '../common/i18n.ts';
import { type CatalogEntry, catalogDocumentFromObject, ConfigError } from '../common/config.ts';
import { parseJson } from '../common/json.ts';

interface CatalogDocument {
  root: string;
  entries: CatalogEntry[];
  defaultCharacter: string | null;
  /** Every publication counts it up by 1. */
  revision: number;
}

export function readCatalogDocument(catalogPath: string): CatalogDocument {
  const raw = parseJson(readFileSync(catalogPath, 'utf8'));
  if (raw === null) throw new ConfigError(i18n.t('appMain:catalog.invalidJson'));
  return { root: resolve(dirname(catalogPath)), ...catalogDocumentFromObject(raw), revision: Number((raw as { revision?: unknown }).revision ?? 0) };
}
