// A character library as the shell reads it: the catalog's rows, and agentd's answer about them.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { CatalogEntry } from '../src/common/config.ts';
import type { Character } from '../src/main/roster.ts';

const PACKAGE = (id: string) => ({ id, version: '1.0.0', package: `packages/${id}/1.0.0.acchar` });

/** A v2 catalog under `library` of `rows`; returns its path. */
export function writeLibrary(library: string, rows: (Partial<CatalogEntry> & { id: string })[], fields: Record<string, unknown> = {}): string {
  const catalog = join(library, 'current.json');
  mkdirSync(library, { recursive: true });
  writeFileSync(catalog, JSON.stringify({ schema: 'endfield-character-library/v2', revision: 1, characters: rows.map((r) => ({ ...PACKAGE(r.id), ...r })), ...fields }));
  return catalog;
}

/** One of `GET /characters`. */
export const listed = (id: string, over: Partial<Character> = {}): Character => ({ ...PACKAGE(id), name: id, installed_at: null, en: '', gender: null, render: true,
  vulkan_frame: true, voice: false, overlay: null, bytes: 0, kept_bytes: 0, origin: null, stage: false, expressions: [], imports: null, appearances: [], outfits: [], warnings: {}, art: {}, ...over });
