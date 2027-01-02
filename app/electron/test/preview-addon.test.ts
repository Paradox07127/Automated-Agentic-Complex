// The macOS preview addon (native/mac/preview.m) in plain Node, built fresh into a temporary directory, against
// test/native/preview-fake-host.c: a child that looks up the addon's rendezvous name as the renderer does, says hello, answers
// `connected` with a JSON event and a 64x32 frame, and echoes every JSON it receives. Its message box is on test/native/alert-watch.m.
import assert from 'node:assert/strict';
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { buildPreviewAddon } from '../native/mac/build.mjs';
import type { PreviewSurface } from '../src/main/preview/session.ts';
import type { MacAddon } from '../src/main/preview/window.ts';
import { sleep, until } from './wait.ts';

const mac = process.platform === 'darwin';
let dir: string, addon: MacAddon, fakeHost: string;
const hosts: ChildProcess[] = [];

before(() => {
  if (!mac) return;
  dir = mkdtempSync(join(tmpdir(), 'addon-'));
  buildPreviewAddon(join(dir, 'preview.node'));
  addon = createRequire(import.meta.url)(join(dir, 'preview.node')) as MacAddon;
  fakeHost = join(dir, 'fake-host');
  execFileSync('xcrun', ['clang', '-O2', '-Wall', '-Werror', '-framework', 'CoreFoundation', '-framework', 'IOSurface',
    join(import.meta.dirname, 'native/preview-fake-host.c'), '-o', fakeHost], { timeout: 120_000 });
});

after(() => {
  if (!mac) return;
  for (const h of hosts) h.kill('SIGKILL');
  rmSync(dir, { recursive: true, force: true });
  // Unset when before() failed; that error is the one to see.
  addon?.stop();
});

interface Host { child: ChildProcess; out: string; exit: number | null }

/** A fake host on the rendezvous name, once it has sent its hello; `takes` is how many messages a host that reads none has room for. */
async function spawnHost(...takes: number[]): Promise<Host> {
  const child = spawn(fakeHost, [addon.rendezvous(), ...takes.map(String)], { stdio: ['ignore', 'pipe', 'inherit'] });
  hosts.push(child);
  const host: Host = { child, out: '', exit: null };
  child.stdout!.on('data', (b: Buffer) => { host.out += b.toString(); });
  child.on('exit', (code) => { host.exit = code ?? -1; });
  await until(5, () => host.out.includes('hello') || host.exit !== null);
  assert.equal(host.out, 'hello\n', `fake host exited ${host.exit}`);
  return host;
}

interface Got { json: string; surface: PreviewSurface | null; sequence: number }

const listen = (into: Got[]) => (json: string, surface: PreviewSurface | null, sequence: number) => { into.push({ json, surface, sequence }); };
const events = (got: Got[]) => got.map((g) => (JSON.parse(g.json) as { event: string }).event);

/** A connection's first three messages: the echoed `connected`, the greeting and the frame, checked. */
async function connectedTo(got: Got[]): Promise<void> {
  await until(3, () => got.length >= 3);
  assert.deepEqual(events(got), ['echo', 'greeting', 'frame'], JSON.stringify(got.map((g) => g.json)));
  assert.equal(got[0]!.json, '{"event":"echo","length":21,"of":{"event":"connected"}}');
  const frame = got[2]!;
  assert.equal(frame.json, '{"event":"frame","load_id":1}');
  assert.equal(frame.sequence, 7);
  assert.ok(frame.surface);
  assert.deepEqual([frame.surface.width, frame.surface.height], [64, 32]);
  assert.equal(frame.surface.handle.length, 8);
  assert.equal(got[0]!.surface, null);
}

// Test the byte limit before any host connects. Child exit can precede the addon's Mach dead-name notification.
test('a message of more than 8192 bytes is refused, also when a character lies across that byte', { skip: !mac && 'the macOS preview addon runs on macOS only' }, () => {
  addon.start(() => {});
  const json = (bytes: number) => `{"op":"${'x'.repeat(bytes - 9)}"}`;
  assert.deepEqual([addon.send(json(8192)), addon.send(json(8193)), addon.send(`${'x'.repeat(8191)}界`)], [true, false, false]);
  addon.stop();
});

let host: Host;
let got: Got[] = [];

test('a start before the hello sends connected after it; the hello reaches nothing, the event and the frame reach JS', { skip: !mac && 'the macOS preview addon runs on macOS only' }, async () => {
  addon.start(listen(got));
  // The page sends at once while the renderer is still starting: up to 16 are kept and follow `connected`.
  for (let i = 0; i < 16; i++) assert.equal(addon.send(`{"op":"view","i":${i}}`), true);
  assert.equal(addon.send('{"op":"view","i":16}'), false, 'past 16 before the hello');
  host = await spawnHost();
  await until(3, () => got.length >= 19);
  await sleep(200);
  const kept = got.splice(3);
  assert.deepEqual(kept.map((g) => (JSON.parse(g.json) as { of: { i: number } }).of.i), [...Array(16).keys()]);
  await connectedTo(got);
});

test('stop sends the host disconnected; nothing after it reaches JS and send is false', { skip: !mac && 'the macOS preview addon runs on macOS only' }, async () => {
  got.length = 0;
  addon.stop();
  await until(3, () => host.exit !== null);
  assert.deepEqual([host.exit, host.out], [0, 'hello\ndisconnected\n']);
  assert.equal(addon.send('{"op":"pause"}'), false);
  await sleep(300);
  assert.deepEqual(got, []);
});

test('a host that dies while started gives exactly one disconnected; a host spawned after it on the same name works', { skip: !mac && 'the macOS preview addon runs on macOS only' }, async () => {
  got = [];
  const first = await spawnHost();
  // The host's hello has gone out; a start that finds it sends connected right away.
  await sleep(200);
  addon.start(listen(got));
  await connectedTo(got);
  got.length = 0;
  first.child.kill('SIGKILL');
  await until(3, () => got.length > 0);
  await sleep(300);
  assert.deepEqual(got.map((g) => [g.json, g.surface, g.sequence]), [['{"event":"disconnected"}', null, 0]]);
  assert.equal(addon.send('{"op":"pause"}'), false);

  got.length = 0;
  const second = await spawnHost();
  await sleep(300);
  assert.deepEqual(got, [], 'the connection ended with the first host; the second one\'s hello reaches nothing');
  const replaced: Got[] = [];
  addon.start(listen(replaced));
  const fresh: Got[] = [];
  addon.start(listen(fresh));
  await until(3, () => fresh.some((g) => g.surface !== null));
  await sleep(200);
  assert.deepEqual(replaced, [], 'the replaced start delivers nothing');
  assert.ok(events(fresh).includes('frame'), JSON.stringify(fresh.map((g) => g.json)));
  assert.equal(addon.send('{"op":"resume"}'), true);
  await until(2, () => fresh.some((g) => g.json.includes('resume')));
  assert.ok(fresh.some((g) => g.json === '{"event":"echo","length":15,"of":{"op":"resume"}}'));
  addon.stop();
  await until(3, () => second.exit !== null);
  assert.equal(second.exit, 0);
});

test('a connection whose first messages the host does not take ends with one disconnected', { skip: !mac && 'the macOS preview addon runs on macOS only' }, async () => {
  const ended: Got[] = [];
  addon.start(listen(ended));
  for (let i = 0; i < 3; i++) assert.equal(addon.send(`{"op":"view","i":${i}}`), true);
  const full = await spawnHost(2);
  await until(3, () => ended.length > 0);
  // The host lives, and its queue is still full: the next start fails the same way.
  const again: Got[] = [];
  addon.start(listen(again));
  await until(3, () => again.length > 0);
  await sleep(300);
  assert.deepEqual([ended, again].map((g) => g.map((m) => m.json)), [['{"event":"disconnected"}'], ['{"event":"disconnected"}']]);
  assert.deepEqual([addon.send('{"op":"resume"}'), full.exit], [false, null]);
  addon.stop();
  full.child.kill('SIGKILL');
  await once(full.child, 'exit');
});

test('a message box asks for the keyboard as it comes, and Return and Esc answer it', { skip: !mac && 'the macOS preview addon runs on macOS only' }, async () => {
  const require = createRequire(import.meta.url), out = join(dir, 'alert-watch.node');
  execFileSync('xcrun', ['clang', '-bundle', '-undefined', 'dynamic_lookup', '-fobjc-arc', '-Wall', '-Werror', '-DNAPI_VERSION=8',
    `-I${(require('node-api-headers') as { include_dir: string }).include_dir}`, '-framework', 'AppKit',
    join(import.meta.dirname, 'native/alert-watch.m'), '-o', out], { timeout: 120_000 });
  const alert = require(out) as { watch(): void; taken(): string; press(key: string): void };
  alert.watch();
  const box = JSON.stringify({ type: 'info', message: 'Download it now?', buttons: ['Download', 'Later'], defaultId: 0, cancelId: 1 });
  const answers: number[] = [];
  for (const key of ['\r', '\x1b']) {
    addon.showAlert(box, (button) => { answers.push(button); });
    alert.press(key);
  }
  await until(3, () => answers.length === 2);
  assert.deepEqual(answers, [0, 1]);
  assert.equal(alert.taken(), 'activate front activate front ');
});
