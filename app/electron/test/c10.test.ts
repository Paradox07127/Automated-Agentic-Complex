import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { type AttentionWindow, hides, parseBlacklist } from '../src/common/attention.ts';

const MATCHES = resolve(import.meta.dirname, '../../../protocol/C10-shared-files/fixtures/blacklist-matches.json');

const window = (w: Partial<AttentionWindow>): AttentionWindow =>
  ({ app: null, bundleId: null, pid: null, windowId: null, title: null, urlHost: null, ...w });

test('the shared blacklist cases agentd\'s Blacklist.hides runs too', () => {
  type Case = { name: string; rules: unknown; window: { app?: string; bundle_id?: string; title?: string; url_host?: string }; hidden: boolean };
  for (const c of (JSON.parse(readFileSync(MATCHES, 'utf8')) as { cases: Case[] }).cases) {
    const w = window({ app: c.window.app ?? null, bundleId: c.window.bundle_id ?? null, title: c.window.title ?? null,
      urlHost: c.window.url_host ?? null });
    assert.equal(hides(parseBlacklist(c.rules), w, []), c.hidden, c.name);
  }
});
