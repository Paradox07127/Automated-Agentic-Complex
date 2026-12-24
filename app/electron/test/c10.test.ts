import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { hides, parseBlacklist } from '../src/common/attention.ts';

const MATCHES = resolve(import.meta.dirname, '../../../protocol/C10-shared-files/fixtures/blacklist-matches.json');

type Case = { name: string; rules: unknown; window: { app?: string; bundle_id?: string; title?: string; url_host?: string }; hidden: boolean };

test('the shell hides the windows agentd hides', () => {
  for (const { name, rules, window: w, hidden } of (JSON.parse(readFileSync(MATCHES, 'utf8')) as { cases: Case[] }).cases) {
    assert.equal(hides(parseBlacklist(rules), { app: w.app ?? null, bundleId: w.bundle_id ?? null, pid: null, windowId: null,
      title: w.title ?? null, urlHost: w.url_host ?? null }, []), hidden, `${name}: ${JSON.stringify(rules)}`);
  }
});
