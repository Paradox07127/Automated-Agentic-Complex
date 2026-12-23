// The computer control host wired as index.ts wires it (src/main/control/shell.ts), over a fake platform helper.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULT_PLUGINS } from '../src/common/plugins.ts';
import type { FakeAnswer } from './fake-helper.ts';
import { BlacklistFile } from '../src/main/attention/blacklist.ts';
import { savedPlugins, shellControl } from '../src/main/control/shell.ts';
import { settle } from './wait.ts';

const ok = (result: Record<string, unknown>): FakeAnswer => ({ ok: true, result });

/** loadConfig's plug-ins and share_screenshots, from a config.json that holds nothing else. */
const saved = (path: string) => {
  const v = JSON.parse(readFileSync(path, 'utf8')) as { plugins?: { computer_use?: unknown; screen_reading?: unknown }; share_screenshots?: boolean };
  const on = v.plugins?.computer_use, reading = v.plugins?.screen_reading ?? false;
  if (typeof on !== 'boolean' || typeof reading !== 'boolean') throw new Error('does not load');
  return { plugins: { ...DEFAULT_PLUGINS, computer_use: on, screen_reading: reading }, shareScreenshots: v.share_screenshots === true };
};

test('what may be read, acted on and pictured follows config.json as it is now; one that does not load allows nothing', () => {
  const dir = mkdtempSync(join(tmpdir(), 'control-')), path = join(dir, 'config.json');
  const enabled = savedPlugins(path, saved);
  const none = { read: false, act: false, images: false };
  let at = Date.now();
  try {
    assert.deepEqual(enabled(), none, 'missing');
    for (const [config, on] of [
      [{ plugins: { computer_use: true } }, { read: true, act: true, images: false }],
      [{ plugins: { computer_use: false, screen_reading: true } }, { read: true, act: false, images: false }],
      [{ plugins: { computer_use: 'yes' } }, none],
      [{ plugins: { computer_use: false }, share_screenshots: true }, { ...none, images: true }],
    ] as const) {
      writeFileSync(path, JSON.stringify(config));
      utimesSync(path, new Date(), new Date(at += 5000));
      assert.deepEqual(enabled(), on, JSON.stringify(config));
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('the blacklist file and the shell\'s own processes reach the host: neither is observed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'control-')), configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ plugins: { computer_use: true } }));
  writeFileSync(join(dir, 'blacklist.json'), JSON.stringify({ bundle_ids: ['com.example.notes'] }));
  const answers: Record<string, FakeAnswer> = {
    'attention.sample': ok({ secure_input: false, locked: false }),
    'apps.running': ok({ apps: [{ pid: 800, name: 'Notes', app_id: 'com.example.notes', launched_at: 2000 },
      { pid: process.pid, name: 'Shell', app_id: 'com.example.shell', launched_at: 4000 }] }),
  };
  const asked: string[] = [], replies: unknown[] = [];
  const control = shellControl({
    argv: ['electron', '.'],
    helper: { request: async (op, params = {}) => {
      asked.push(op);
      if (op === 'control.respond') replies.push((params.response as { error?: { code: string } }).error?.code);
      return answers[op] ?? { ok: false, error: { code: 'unsupported', message: '' } };
    } },
    supportDir: dir, configPath, blacklist: new BlacklistFile(join(dir, 'blacklist.json')), saved, ownPids: () => [process.pid],
    panelFocused: () => false, log: () => {}, onState: () => {},
  })!;
  try {
    for (const pid of [800, process.pid]) {
      control.event('control.request', { conn: pid, request: { id: 'r', method: 'desktop_observe', session_id: 's1', params: { target: { pid } } } });
      await settle(30);
    }
    assert.deepEqual([replies, asked.includes('control.observe')], [['blacklisted', 'target_ambiguous'], false]);
  } finally {
    void control.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});
