// The renderers of the players beside her (src/main/renderer/table-guests.ts), against a Node script that connects as one.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { Config } from '../src/common/config.ts';
import { flushLogs } from '../src/main/log.ts';
import { TableGuests } from '../src/main/renderer/table-guests.ts';
import { until } from './wait.ts';

/** Names the package it was started with in its hello and in `got`, acks every request and appends each line it gets to `got`. */
const renderer = (got: string) => `import { appendFileSync } from 'node:fs';
import { connect } from 'node:net';
const arg = (name) => process.argv[process.argv.indexOf('--agentic-complex-' + name) + 1];
const socket = connect(arg('host-socket')), send = (m) => socket.write(JSON.stringify({ v: 1, ...m }) + '\\n');
send({ type: 'hello', role: 'avatar', pid: process.pid, protocol: 3, character: arg('character'), capabilities: ['room'] });
appendFileSync(${JSON.stringify(got)}, 'wears ' + arg('character') + '\\npicture ' + arg('picture') + '\\n');
let rest = '';
socket.on('data', (d) => {
  const lines = (rest + d).split('\\n');
  rest = lines.pop();
  for (const line of lines) {
    appendFileSync(${JSON.stringify(got)}, line + '\\n');
    const { req } = JSON.parse(line);
    if (req !== undefined) send({ type: 'ack', req, ok: true });
  }
});
socket.on('close', () => process.exit(0));
`;

test('a guest who wears an imported model takes the seat in it',
  { skip: process.platform === 'win32' && 'on Windows the renderer owns the pipe; the script connects to a Unix socket' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'g-')), script = join(dir, 'avatar.mjs'), got = join(dir, 'got'), log: string[] = [];
    writeFileSync(script, renderer(got));
    const config = { supportDir: dir, agentdStateDir: dir, avatarExecutable: process.execPath, characters: [{ id: 'birch', name: 'Birch', renderEnabled: true }],
      worn: [{ id: 'robe', name: 'Robe', by: 'birch' }] } as unknown as Config;
    const launch = { config, settings: () => ({}), state: () => ({ last_appearance: { birch: 'robe' } }), platform: 'mac' as const, captureDir: dir, picture: () => '/art/picture', prefix: [script] };
    let failed = 0;
    const guests = new TableGuests({ host: { transport: 'unix', pid: 1, build: { git: 't', version: 't' }, fps: () => ({ userFps: 60, batteryLow: true }), log: (l) => log.push(l) },
      launch: () => launch, window: () => 7, changed: () => {}, failed: () => { failed += 1; } });
    // Locked before the seat is made.
    guests.setSystemPaused(true);
    try {
      guests.sync({ phase: 'player', guests: ['birch'] });
      const seated = () => existsSync(got) && readFileSync(got, 'utf8').includes('"type":"room"');
      await until(10, () => failed > 0 || seated());
      assert.deepEqual([failed, seated()], [0, true], log.join('\n'));
      assert.match(readFileSync(got, 'utf8'), /^wears robe\npicture \/art\/picture$/m);
      const tiers = readFileSync(got, 'utf8').split('\n').flatMap((l) => (l.includes('"fps_tier"') ? [JSON.parse(l)] : []));
      assert.ok(tiers.length > 0 && tiers.every((m) => m.tier === 'paused'), JSON.stringify(tiers));
    } finally {
      await guests.stop();
      await flushLogs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

test('a guest stays seated for the results and goes as the lobby opens',
  { skip: process.platform === 'win32' && 'on Windows the renderer owns the pipe; the script connects to a Unix socket' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'g-')), script = join(dir, 'avatar.mjs');
    writeFileSync(script, renderer(join(dir, 'got')));
    const config = { supportDir: dir, agentdStateDir: dir, avatarExecutable: process.execPath, characters: [{ id: 'birch', name: 'Birch', renderEnabled: true }],
      worn: [] } as unknown as Config;
    const guests = new TableGuests({ host: { transport: 'unix', pid: 1, build: { git: 't', version: 't' }, fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} },
      launch: () => ({ config, settings: () => ({}), state: () => ({}), platform: 'mac' as const, captureDir: dir, picture: () => null, prefix: [script] }),
      window: () => 7, changed: () => {}, failed: () => {} });
    try {
      guests.sync({ mode: 'landlord', phase: 'trick', guests: ['birch'] });
      assert.ok(await until(10, () => guests.pids().length === 1));
      const [pid] = guests.pids();
      guests.sync({ mode: 'landlord', phase: 'game_over', guests: ['birch'] });
      assert.deepEqual(guests.pids(), [pid]);
      guests.sync({ mode: 'lobby', phase: 'lobby' });
      assert.deepEqual(guests.pids(), []);
    } finally {
      await guests.stop();
      await flushLogs();
      rmSync(dir, { recursive: true, force: true });
    }
  });

test('a live render setting change reaches each seated guest',
  { skip: process.platform === 'win32' && 'on Windows the renderer owns the pipe; the script connects to a Unix socket' }, async () => {
    const dir = mkdtempSync(join(tmpdir(), 'g-')), script = join(dir, 'avatar.mjs'), got = join(dir, 'got');
    writeFileSync(script, renderer(got));
    const config = { supportDir: dir, agentdStateDir: dir, avatarExecutable: process.execPath, characters: [{ id: 'birch', name: 'Birch', renderEnabled: true }],
      worn: [] } as unknown as Config;
    const settings: Record<string, unknown> = { render_photo_filter: 'none', render_outfield_light: false };
    const guests = new TableGuests({ host: { transport: 'unix', pid: 1, build: { git: 't', version: 't' }, fps: () => ({ userFps: 60, batteryLow: true }), log: () => {} },
      launch: () => ({ config, settings: () => settings, state: () => ({}), platform: 'mac' as const, captureDir: dir, picture: () => '/art/picture', prefix: [script] }),
      window: () => 7, changed: () => {}, failed: () => {} });
    try {
      guests.sync({ phase: 'player', guests: ['birch'] });
      await until(10, () => existsSync(got) && readFileSync(got, 'utf8').includes('"type":"room"'));
      settings.render_photo_filter = 'warm';
      settings.render_outfield_light = true;
      guests.renderLive(['render_photo_filter', 'render_outfield_light']);
      const renders = () => readFileSync(got, 'utf8').split('\n').flatMap((l) => (l.includes('"type":"set_render"') ? [JSON.parse(l)] : []));
      assert.ok(await until(10, () => renders().some((m) => m.filter === 'warm' && m.light?.outfield === true)), JSON.stringify(renders()));
    } finally {
      await guests.stop();
      await flushLogs();
      rmSync(dir, { recursive: true, force: true });
    }
  });
