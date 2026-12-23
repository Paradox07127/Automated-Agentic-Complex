import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { type AttentionWindow, hides, parseBlacklist, titlePattern } from '../src/common/attention.ts';

const MATCHES = resolve(import.meta.dirname, '../../../protocol/C10-shared-files/fixtures/blacklist-matches.json');

type Window = { app?: string; bundle_id?: string; title?: string; url_host?: string };
type Case = { name: string; rules: unknown; window: Window; hidden: boolean };
const shared = JSON.parse(readFileSync(MATCHES, 'utf8')) as {
  cases: Case[]; dialect: { cases: Case[] }; generated: { cases: [unknown, [Window, boolean][]][] } };

const window = (w: Window): AttentionWindow =>
  ({ app: w.app ?? null, bundleId: w.bundle_id ?? null, pid: null, windowId: null, title: w.title ?? null, urlHost: w.url_host ?? null });

const object = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const notStrings = (o: Record<string, unknown>, fields: string[]) =>
  fields.some((f) => f in o && !(Array.isArray(o[f]) && o[f].every((s) => typeof s === 'string')));

/** blacklist.json cannot be read: not an object, a rule list that is not a list of strings, or an allow entry that is not
 *  an object. */
const malformed = (rules: unknown): boolean => !object(rules) || notStrings(rules, ['bundle_ids', 'app_names', 'domains', 'title_patterns'])
  || ('allow' in rules && (!object(rules.allow) || notStrings(rules.allow, ['bundle_ids', 'app_names', 'domains'])));

const titleRules = (rules: unknown): string[] =>
  (object(rules) && Array.isArray(rules.title_patterns) && rules.title_patterns.every((p) => typeof p === 'string') ? rules.title_patterns : []);

type Judged = [rules: unknown, window: Window, hidden: boolean, at: string];

test('the shell hides every window agentd hides; it hides more only for a title rule it cannot read, and unreadable rules hide every window', () => {
  const cases: Judged[] = [
    ...[...shared.cases, ...shared.dialect.cases].map((c): Judged => [c.rules, c.window, c.hidden, c.name]),
    ...shared.generated.cases.flatMap(([rules, windows], n) => windows.map(([w, hidden]): Judged =>
      [rules, w, hidden, `generated case ${n}: ${JSON.stringify(rules)} ${JSON.stringify(w)}`])),
  ];
  assert.ok(cases.length > 0, MATCHES);
  for (const [rules, w, hidden, at] of cases) {
    const unread = titleRules(rules).some((p) => titlePattern(p).unread !== null);
    assert.equal(hides(parseBlacklist(rules), window(w), []), hidden || unread || malformed(rules), at);
  }
});
