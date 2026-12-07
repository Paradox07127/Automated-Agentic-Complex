// docs/manual: every entry's head parses, its ids and links point at what exists in the app.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const manual = join(root, 'docs/manual');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

const KEYS = new Set(['id', 'group', 'title', 'order', 'plugin', 'target', 'related']);
const REQUIRED = ['id', 'group', 'title', 'order'];

interface Entry {
  file: string;
  head: Record<string, string>;
  body: string;
}

/** The `key: value` lines between the opening `---` pair; throws on anything else. */
function parse(file: string, text: string): Entry {
  const lines = text.split('\n');
  if (lines[0] !== '---') throw new Error(`${file}: does not start with ---`);
  const end = lines.indexOf('---', 1);
  if (end < 0) throw new Error(`${file}: no closing ---`);
  const head: Record<string, string> = {};
  for (const line of lines.slice(1, end)) {
    const m = /^([a-z]+): (.+)$/.exec(line);
    if (!m) throw new Error(`${file}: head line is not key: value: ${line}`);
    const key = m[1]!;
    if (!KEYS.has(key)) throw new Error(`${file}: unknown key ${key}`);
    if (key in head) throw new Error(`${file}: key ${key} twice`);
    head[key] = m[2]!.trim();
  }
  return { file, head, body: lines.slice(end + 1).join('\n') };
}

const index = JSON.parse(readFileSync(join(manual, 'index.json'), 'utf8')) as { groups: Array<{ id: string; label: string }> };
const groupIds = index.groups.map((g) => g.id);

const entries: Entry[] = readdirSync(manual)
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
