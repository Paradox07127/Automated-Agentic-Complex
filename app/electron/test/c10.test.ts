import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { type AttentionWindow, hides, parseBlacklist, titlePattern } from '../src/common/attention.ts';

const MATCHES = resolve(import.meta.dirname, '../../../protocol/C10-shared-files/fixtures/blacklist-matches.json');

type Window = { app?: string; bundle_id?: string; title?: string; url_host?: string };
type Case = { name: string; rules: unknown; window: Window; hidden: boolean };
type Runs = [number, number][];
const shared = JSON.parse(readFileSync(MATCHES, 'utf8')) as {
  cases: Case[]; dialect: { cases: Case[] }; generated: { cases: [unknown, [Window, boolean][]][] };
  classes: { unicode: string; w: Runs; d: Runs; s: Runs; unassigned: Runs } };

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

// The title rules of the fixture Python compiles and the shell does not translate: flags, a named character, a lookbehind,
// a backreference (numbered or named), an atomic group, a conditional, a repeat right after a comment, and repeats
// JavaScript cannot compile (possessive, of a lookahead). Every other rule there it reads as Python does, or Python
// cannot compile.
const UNTRANSLATED = new Set(['\\N{LATIN SMALL LETTER A}', '\\N{DIGIT ONE}', '(?i)bank', '(?i:bank)', '(?<=my )bank', '(\\d)\\1',
  '(?P<y>\\d)(?P=y)', '(?:(?P<a>x)|y)+(?P=a)$', '(?:(?P<a>x)|y)(?P=a)', '(?>ba)nk', '(b)?(?(1)ank|x)', 'ab(?#c)?c', 'a*+b',
  'x*+', '(?=b)*bank', '(?=x)*']);
// The rules there Python cannot compile: agentd hides every window with a title for them. Its re cannot hold a repeat
// count from 4294967295 on, nor groups nested hundreds deep.
const PYTHON_REJECTS = new Set(['(unclosed', '[unclosed', '(?<w>bank)', '\\p{L}', 'x{2,1}', '(?<=x+)bank', '(?P<a>b(?P=a))', '(?P<a>b)|(?P<a>x)',
  'x{2}(?#c)?', 'a{4294967296}', 'a{1,4294967295}', `${'('.repeat(1000)}a${')'.repeat(1000)}`, `${'(?:'.repeat(600)}a${')'.repeat(600)}`]);

type Judged = [rules: unknown, window: Window, hidden: boolean, at: string];

test('the shared blacklist cases agentd\'s Blacklist.hides runs too', () => {
  assert.ok(shared.cases.length > 0, MATCHES);
  for (const c of shared.cases) assert.equal(hides(parseBlacklist(c.rules), window(c.window), []), c.hidden, c.name);
});

test('over the named, dialect and generated cases the shell hides whatever agentd hides, more only under a title rule of the untranslated list, and then every window; any rules fail closed', () => {
  const cases: Judged[] = [
    ...shared.cases.map((c): Judged => [c.rules, c.window, c.hidden, c.name]),
    ...shared.dialect.cases.map((c): Judged => [c.rules, c.window, c.hidden, c.name]),
    ...shared.generated.cases.flatMap(([rules, windows], n) => windows.map(([w, hidden]): Judged =>
      [rules, w, hidden, `generated case ${n}: ${JSON.stringify(rules)} ${JSON.stringify(w)}`])),
  ];
  let stricter = 0, translatedMisses = 0, untitledReads = 0;
  for (const [rules, w, hidden, at] of cases) {
    const got = hides(parseBlacklist(rules), window(w), []);
    const unread = titleRules(rules).some((p) => titlePattern(p).unread !== null);
    if (got !== hidden) {
      assert.ok(got && unread, `${at}: the shell ${got ? 'hides' : 'shows'} it, agentd does not`);
      stricter++;
    }
    if (unread) assert.equal(got, true, at);
    if (malformed(rules)) assert.equal(got, true, at);
    if (!hidden && w.title && titleRules(rules).some((p) => /\\[dDwWsSbBAZ]|\$|\{,|\.|\(\?P/.test(p))) translatedMisses++;
    if (!unread && !malformed(rules) && w.title === undefined && titleRules(rules).length > 0) untitledReads++;
  }
  // Both ways exercised: unread rules hide more here, translated ones still let titles they do not match through, and
  // windows without a title meet translated rules.
  assert.ok(stricter >= 50, `${stricter} cases the shell hides and agentd does not`);
  assert.ok(translatedMisses >= 100, `${translatedMisses} titled windows a translated rule leaves shown`);
  assert.ok(untitledReads >= 50, `${untitledReads} windows without a title under translated rules`);
  for (const p of new Set(cases.flatMap(([rules]) => titleRules(rules)))) {
    const { unread } = titlePattern(p);
    assert.equal(unread !== null, UNTRANSLATED.has(p) || PYTHON_REJECTS.has(p), `${JSON.stringify(p)}: ${unread}`);
  }
});

test('the translations of \\w \\d \\s, their complements, in a class and out of one, take every code point Python\'s re takes', () => {
  const { classes } = shared;
  const within = (runs: Runs, cp: number) => {
    let lo = 0, hi = runs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (cp < runs[mid][0]) hi = mid - 1;
      else if (cp > runs[mid][1]) lo = mid + 1;
      else return true;
    }
    return false;
  };
  const forms = (['w', 'd', 's'] as const).flatMap((k) => [
    [k, true, `^\\${k}$`], [k, true, `^[\\${k}]$`], [k, false, `^[^\\${k}]$`],
    [k, false, `^\\${k.toUpperCase()}$`], [k, false, `^[\\${k.toUpperCase()}]$`], [k, true, `^[^\\${k.toUpperCase()}]$`],
  ] as const).map(([k, member, p]) => [k, member, titlePattern(p).regex, p] as const);
  const others: string[] = [];
  for (let cp = 0; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const c = String.fromCodePoint(cp);
    for (const [k, member, regex, p] of forms) {
      if (regex.test(c) === (within(classes[k], cp) === member)) continue;
      // A code point Python's Unicode data does not know may be one JavaScript's newer data does.
      if (!within(classes.unassigned, cp)) others.push(`${p} U+${cp.toString(16)}`);
    }
  }
  assert.deepEqual(others, [], `Python's Unicode ${classes.unicode}`);
});
