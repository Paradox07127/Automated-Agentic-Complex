import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { removeBrowserHost } from '../src/main/platform/old-browser-host.ts';

const MANIFEST = 'local.agenticcomplex.agentd.json';

for (const platform of ['mac', 'windows'] as const) test(`${platform}: the browser extension's registration of an earlier version is taken away once; another program's stays`, async () => {
  const root = mkdtempSync(join(tmpdir(), 'browser-host-')), supportDir = join(root, 'support');
  const chrome = join(root, 'Library/Application Support/Google/Chrome/NativeMessagingHosts');
  const put = (path: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, '{}'); };
  const removed: string[] = [], log: string[] = [];
  const run = () => removeBrowserHost({ supportDir, home: root, platform, log: (line) => log.push(line),
    registry: () => ({ remove: async (key) => { removed.push(key); if (key.includes('Edge')) throw new Error('not there'); } }) });
  try {
    put(join(chrome, MANIFEST));
    mkdirSync(join(root, 'Library/Application Support/Chromium/NativeMessagingHosts', MANIFEST), { recursive: true });  // one that cannot be deleted
    await run();
    assert.ok(existsSync(join(chrome, MANIFEST)), 'one this app did not register');
    put(join(supportDir, 'native-host', MANIFEST));
    put(join(chrome, 'com.other.app.json'));
    await run();
    assert.ok(!existsSync(join(supportDir, 'native-host')));
    if (platform === 'mac') assert.deepEqual(readdirSync(chrome), ['com.other.app.json']);
    else assert.deepEqual(removed, ['Google\\Chrome', 'Microsoft\\Edge'].map((b) => `HKCU\\Software\\${b}\\NativeMessagingHosts\\local.agenticcomplex.agentd`));
    const lines = log.length;
    await run();
    assert.equal(log.length, lines, 'nothing is left to do at the next start');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
