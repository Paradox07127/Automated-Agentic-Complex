// docs/manual: every entry's head parses, its ids and links point at what exists in the app.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MANUAL, parse, type ManualSource } from '../../src/features/help/manual';
import { TOURS } from '../../src/guide/tours';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const manual = join(root, 'docs/manual');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

const REQUIRED = ['id', 'group', 'title', 'order'];

const index = JSON.parse(readFileSync(join(manual, 'index.json'), 'utf8')) as { groups: Array<{ id: string; label: string }> };
const groupIds = index.groups.map((g) => g.id);

const entries: ManualSource[] = readdirSync(manual)
  .filter((d) => statSync(join(manual, d)).isDirectory())
  .flatMap((d) =>
    readdirSync(join(manual, d))
      .filter((f) => f.endsWith('.md'))
      .map((f) => parse(`${d}/${f}`, readFileSync(join(manual, d, f), 'utf8'))),
  );

const pluginIds = (JSON.parse(read('protocol/plugins/plugins.json')) as Array<{ id: string }>).map((p) => p.id);

// RAW rows of the settings registry: [id, group, …].
const registry = read('web/src/pages/settings/registry.ts');
const rawBlock = registry.slice(registry.indexOf('const RAW: Raw[] = ['), registry.indexOf('];', registry.indexOf('const RAW: Raw[] = [')));
const rows = new Map([...rawBlock.matchAll(/^\s*\['([^']+)', '([^']+)'/gm)].map((m) => [m[1]!, m[2]!]));
const hotkeys = new Set([...rows.keys()].filter((id) => id.startsWith('hk_')));

// The pages of NavTarget in shell/nav.ts.
const nav = read('web/src/shell/nav.ts');
const navType = nav.slice(nav.indexOf('export type NavTarget'), nav.indexOf('export type PageId'));
const pages = new Set([...navType.matchAll(/page: '(\w+)'/g)].map((m) => m[1]));

describe('docs/manual', () => {
  it('reads the sources it checks against', () => {
    expect(groupIds.length).toBeGreaterThan(0);
    expect(entries.length).toBeGreaterThan(0);
    expect(rows.size).toBeGreaterThan(100);
    expect(hotkeys.has('hk_ptt')).toBe(true);
    expect(pages.has('settings')).toBe(true);
  });

  it('gives every entry the required keys, its file name as id and a known group', () => {
    for (const e of entries) {
      for (const k of REQUIRED) expect(e.head[k], `${e.file}: ${k}`).toBeTruthy();
      expect(`${e.head.group}/${e.head.id}.md`, e.file).toBe(e.file);
      expect(groupIds, e.file).toContain(e.head.group);
      expect(e.head.order, e.file).toMatch(/^\d+$/);
    }
  });

  it('bundles every entry into the app', () => {
    expect(MANUAL.map((e) => `${e.group}/${e.id}.md`).sort()).toEqual(entries.map((e) => e.file).sort());
  });

  it('keeps entry ids unique', () => {
    const ids = entries.map((e) => e.head.id);
    expect(ids.filter((id, i) => ids.indexOf(id) !== i)).toEqual([]);
  });

  it.each(pluginIds)('has an entry for capability %s', (id) => {
    expect(entries.filter((e) => e.head.plugin === id).map((e) => e.file), id).not.toEqual([]);
  });

  it('names only known capabilities', () => {
    for (const e of entries) if (e.head.plugin) expect(pluginIds, e.file).toContain(e.head.plugin);
  });

  it('lands each target on a page of NavTarget and a settings row of the registry', () => {
    for (const e of entries) {
      if (!e.head.target) continue;
      const t = JSON.parse(e.head.target) as { page: string; group?: string; item?: string };
      expect(pages, e.file).toContain(t.page);
      if (t.page === 'settings' && t.item !== undefined) {
        expect(rows.has(t.item), `${e.file}: ${t.item}`).toBe(true);
        if (t.group !== undefined) expect(rows.get(t.item), `${e.file}: ${t.item} in ${t.group}`).toBe(t.group);
      }
    }
  });

  it('names only strong tours that exist as its tour', () => {
    const strong = new Set(TOURS.filter((t) => t.kind === 'strong').map((t) => t.id));
    const named = entries.filter((e) => e.head.tour);
    expect(named.length).toBeGreaterThan(0);
    for (const e of named) expect(strong.has(e.head.tour!), `${e.file}: ${e.head.tour}`).toBe(true);
  });

  it('relates only to entries that exist', () => {
    const ids = new Set(entries.map((e) => e.head.id));
    for (const e of entries) {
      for (const r of (e.head.related ?? '').split(',').map((s) => s.trim()).filter(Boolean)) expect(ids.has(r), `${e.file}: ${r}`).toBe(true);
    }
  });

  it('writes keys only as hotkey rows of the registry', () => {
    for (const e of entries) {
      for (const m of e.body.matchAll(/\{key:([^}]*)\}/g)) expect(hotkeys.has(m[1]!), `${e.file}: {key:${m[1]}}`).toBe(true);
    }
  });
});
