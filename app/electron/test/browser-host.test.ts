// The browser extension's native messaging host on Windows (src/main/browser-host.ts) over a fake registry.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HOST_KEYS, HOST_NAME, macHostKeys, manifestDirs, type RegistryPort, removeHostKeysSync, syncBrowserHost } from '../src/main/browser-host.ts';
import { browserHostPlaces } from '../src/main/platform/browser.ts';

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'browser-host-')), browser = join(root, 'agent', 'browser');
  mkdirSync(browser, { recursive: true });
  writeFileSync(join(browser, 'native_host.py'), '');
  writeFileSync(join(browser, 'extension-origin'), 'chrome-extension://abcdefghijklmnopabcdefghijklmnop/\n');
  const keys = new Map<string, string>(), calls: string[] = [], lines: string[] = [];
  const registry: RegistryPort = {
    set: async (key, value) => { calls.push(`set ${key}`); keys.set(key, value); },
    remove: async (key) => {
      calls.push(`remove ${key}`);
      if (!keys.delete(key)) throw new Error('not there');
    },
  };
  const options = { supportDir: join(root, 'Agentic Complex'), agentdStateDir: join(root, 'state 状态'), python: join(root, 'runtime', 'python', 'python.exe'),
    pythonFlags: ['-I', '-B'], script: join(browser, 'native_host.py'), registry, keys: HOST_KEYS, platform: 'windows' as const,
    log: (l: string) => lines.push(l) };
  return { root, keys, calls, lines, options, done: () => rmSync(root, { recursive: true, force: true }) };
}

test('browser host: on, Chrome\'s and Edge\'s HKCU keys name a manifest in the support dir whose .cmd runs python.exe', async () => {
  const h = setup();
  await syncBrowserHost(true, h.options);
  const dir = join(h.options.supportDir, 'native-host'), manifest = join(dir, `${HOST_NAME}.json`);
  assert.deepEqual(HOST_KEYS, ['HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\local.agenticcomplex.agentd',
    'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\local.agenticcomplex.agentd']);
  assert.deepEqual([...h.keys], HOST_KEYS.map((k) => [k, manifest]));
  const m = JSON.parse(readFileSync(manifest, 'utf8')) as Record<string, unknown>;
  assert.deepEqual(m, { name: HOST_NAME, description: 'Agentic Complex agentd browser bridge', path: join(dir, 'native-host.cmd'), type: 'stdio',
    allowed_origins: ['chrome-extension://abcdefghijklmnopabcdefghijklmnop/'] });
  const cmd = readFileSync(join(dir, 'native-host.cmd'), 'utf8');
  // The state dir is not ASCII, so the .cmd starts python.exe through PowerShell (onboarding.ts binScript).
  const encoded = /-EncodedCommand (\S+)\r\n$/.exec(cmd)?.[1] ?? '';
  const command = Buffer.from(encoded, 'base64').toString('utf16le');
  assert.ok(cmd.startsWith('@echo off\r\nset "AGENTIC_COMPLEX_ARGS=%*"\r\n'), cmd);
  for (const part of [h.options.python, h.options.script, h.options.agentdStateDir]) assert.ok(command.includes(part), command);
  assert.deepEqual(h.lines, [`BROWSER_HOST registered ${manifest}`]);
  h.done();
});

test('browser host: turned off it takes the keys and files away; off with nothing registered it touches nothing', async () => {
  const h = setup();
  await syncBrowserHost(false, h.options);
  assert.deepEqual([h.calls, h.lines], [[], []]);
  await syncBrowserHost(true, h.options);
  await syncBrowserHost(false, h.options);
  assert.deepEqual(h.keys.size, 0);
  assert.equal(existsSync(join(h.options.supportDir, 'native-host')), false);
  assert.deepEqual(h.calls.slice(2), HOST_KEYS.map((k) => `remove ${k}`));
  assert.equal(h.lines.at(-1), 'BROWSER_HOST removed');
  h.done();
});

test('browser host on uninstall: deletes exactly the keys install writes, at once, passing over one that is not there', () => {
  const removed: string[] = [];
  const result = removeHostKeysSync(browserHostPlaces('windows').keys, (key) => {
    removed.push(key);
    if (key === HOST_KEYS[0]) throw new Error('not there');
  });
  assert.equal(result, undefined);
  assert.deepEqual(removed, HOST_KEYS);
  // On macOS the install list is the browsers' directories, never a registry key.
  assert.ok(browserHostPlaces('mac').keys.every((k) => !k.startsWith('HKCU\\')));
});

test('browser host on macOS: each installed Chromium browser\'s NativeMessagingHosts dir gets the manifest naming an executable sh wrapper', async () => {
  const h = setup();
  const home = join(h.root, 'home'), support = join(home, 'Library', 'Application Support');
  for (const dir of ['Google/Chrome', 'BraveSoftware/Brave-Browser']) mkdirSync(join(support, dir), { recursive: true });
  const keys = macHostKeys(home);
  assert.deepEqual(keys, [join(support, 'Google/Chrome', 'NativeMessagingHosts'), join(support, 'BraveSoftware/Brave-Browser', 'NativeMessagingHosts')]);
  const options = { ...h.options, python: join(h.root, 'runtime', 'bin', 'python3'), registry: manifestDirs(), keys, platform: 'mac' as const };
  await syncBrowserHost(true, options);
  const wrapper = join(options.supportDir, 'native-host', 'native-host');
  for (const key of keys) {
    const m = JSON.parse(readFileSync(join(key, `${HOST_NAME}.json`), 'utf8')) as Record<string, unknown>;
    assert.equal(m.path, wrapper);
    assert.deepEqual(m.allowed_origins, ['chrome-extension://abcdefghijklmnopabcdefghijklmnop/']);
  }
  if (process.platform !== 'win32') assert.equal(statSync(wrapper).mode & 0o777, 0o700);
  const sh = readFileSync(wrapper, 'utf8');
  assert.ok(sh.startsWith('#!/bin/sh\nexec '), sh);
  for (const part of [options.python, options.script, options.agentdStateDir]) assert.ok(sh.includes(part), sh);
  await syncBrowserHost(false, options);
  for (const key of keys) assert.equal(existsSync(join(key, `${HOST_NAME}.json`)), false);
  h.done();
});
