// The browser extension's native messaging host (src/main/browser-host.ts): Windows over a fake registry, macOS over directories.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HOST_KEYS, HOST_NAME, macHostKeys, manifestDirs, type RegistryPort, syncBrowserHost } from '../src/main/browser-host.ts';

for (const platform of ['windows', 'mac'] as const) {
  test(`${platform}: the browsers reach agentd only while the plug-in is on, and only from our extension`, async (t) => {
    const root = mkdtempSync(join(tmpdir(), 'browser-host-')), browser = join(root, 'browser');
    t.after(() => rmSync(root, { recursive: true, force: true }));
    for (const dir of [browser, join(root, 'Library/Application Support/Google/Chrome')]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(browser, 'native_host.py'), '');
    writeFileSync(join(browser, 'extension-origin'), 'chrome-extension://abc/\n');
    const values = new Map<string, string>();
    const fake: RegistryPort = { set: async (key, value) => { values.set(key, value); }, remove: async (key) => { values.delete(key); } };
    const keys = platform === 'windows' ? HOST_KEYS : macHostKeys(root);
    const manifests = () => (platform === 'windows' ? [...values.values()] : keys.map((dir) => join(dir, `${HOST_NAME}.json`))).filter((f) => existsSync(f));
    const options = { supportDir: join(root, 'support'), agentdStateDir: join(root, 'state'), python: join(root, 'python'), pythonFlags: [],
      script: join(browser, 'native_host.py'), registry: platform === 'windows' ? fake : manifestDirs(), keys, platform, log: () => {} };
    await syncBrowserHost(true, options);
    assert.equal(manifests().length, keys.length);
    for (const file of manifests()) {
      const m = JSON.parse(readFileSync(file, 'utf8')) as { path: string; allowed_origins: string[] };
      assert.deepEqual(m.allowed_origins, ['chrome-extension://abc/']);
      assert.ok(existsSync(m.path));
      if (platform === 'mac' && process.platform !== 'win32') assert.equal(statSync(m.path).mode & 0o777, 0o700);
    }
    await syncBrowserHost(false, options);
    assert.deepEqual([manifests(), values.size], [[], 0]);
  });
}
