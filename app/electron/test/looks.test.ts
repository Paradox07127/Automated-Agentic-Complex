// Switching the character and changing her looks against an in-test avatar on the host link, and what they remember.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { handle } from '../src/common/bridge.ts';
import type { C3Message } from '../src/common/c3.ts';
import { foldSettingRows, storedModSettings } from '../src/common/looks.ts';
import { PageSession } from '../src/common/page.ts';
import { CharacterSwitch, type SwitchPorts } from '../src/common/switch.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { avatarOps } from '../src/main/ops/avatar.ts';
import { characterOps } from '../src/main/ops/character.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import { readState } from '../src/main/placement/store.ts';
import { HostLink } from '../src/main/renderer/link.ts';
import { AvatarLooks, linkSwitchPorts, type LooksOptions, rememberedLooks } from '../src/main/renderer/looks.ts';
import { FakeAvatar, linkEnd, WAIT_OUT_SCALE } from './fake-avatar.ts';
import { opsContext } from './ops-context.ts';
import { sleep, until } from './wait.ts';

const APPEARANCES = [{ id: 'default', name: '默认' }, { id: 'summer', name: '夏装', kind: 'imported' }];
const LAYERS = [{ id: 'coat', name: '外套' }, { id: 'hat', name: '帽子' }];

/** The mod switches of each appearance the fake draws, with their defaults. */
const MOD_TABLES: Record<string, Record<string, number>> = { default: { coat: 0 }, summer: { coat: 0, color: 0 } };

/** Answers as the Metal renderer does; types in `ignore` get no reply. */
class LooksAvatar extends FakeAvatar {
  character: string;
  appearance = 'default';
  hidden: string[] = [];
  readonly ignore = new Set<string>();

  constructor(link: HostLink, o: { hello?: Record<string, unknown>; waitsOut?: string } = {}) {
    super(link, o);
    this.character = 'aster';
    this.onReceive = (m) => this.answer(m);
    this.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 1, character: 'aster', capabilities: ['ack', 'actions', 'layers', 'mod_settings'],
      ...this.looks(), ...o.hello });
  }

  private looks(): Record<string, unknown> {
    return { appearance: this.appearance, appearances: APPEARANCES, layers: LAYERS, hidden_layers: this.hidden };
  }

  private answer(m: C3Message): void {
    if (this.ignore.has(m.type)) return;
    if (m.type === 'set_character') {
      if (m.id === 'cedar') return this.send({ type: 'character_change_failed', id: m.id, reason: 'load_failed', detail: 'missing clip idle' });
      this.character = m.id as string;
      this.appearance = typeof m.appearance === 'string' ? m.appearance : 'default';
      this.hidden = Array.isArray(m.hidden_layers) ? m.hidden_layers as string[] : [];
      this.send({ type: 'character_changed', id: m.id, ms: 100, ...this.looks() });
    } else if (m.type === 'set_appearance') {
      this.appearance = m.id as string;
      this.send({ type: 'appearance_changed', id: m.id });
    } else if (m.type === 'set_layers') {
      const hidden = m.hidden as string[];
      this.hidden = hidden;
      this.send({ type: 'layers_changed', hidden });
    } else if (m.type === 'set_mod_settings') {
      const table = MOD_TABLES[m.appearance as string];
      if (!table) return this.send({ type: 'ack', req: m.req, ok: false, error: 'invalid' });
      this.send({ type: 'ack', req: m.req, ok: true });
      const values = m.values as Record<string, number>;
      const drawn = Object.fromEntries(Object.entries(table).map(([k, d]) => [k, values[k] ?? d]));
      const adjusted = Object.keys(table).filter((k) => !(k in values)).map((id) => ({ id, reason: 'defaulted' }));
      this.send({ type: 'mod_settings', req: m.req, character: m.character, appearance: m.appearance, values: drawn,
        ...(adjusted.length > 0 ? { adjusted } : {}) });
    } else if (typeof m.req === 'number') {
      this.send({ type: 'ack', req: m.req, ok: true });
    }
  }

  sent(type: string): C3Message[] { return this.got.filter((m) => m.type === type); }
}

/** agentd's switch routes as a fake: `prepare` gives `s1`, `commit` and `abort` succeed. */
function fakeAgentd() {
  const calls: string[] = [];
  const reply = (status: number, body: Record<string, unknown>) => ({ status, body });
  const respond = async (method: string, path: string, json?: unknown) => {
    const id = (json as Record<string, string> | undefined)?.id ?? (json as Record<string, string> | undefined)?.switch_id;
    calls.push(`${method} ${path}${id ? ` ${id}` : ''}`);
    if (path === '/state') return reply(200, { character: 'aster' });
    return reply(200, path === '/character/prepare' ? { switch_id: `s-${id}` } : { ok: true, changed: true });
  };
  return { calls, json: respond };
}

/** A support dir and config.json, the host link, her looks, the switch and the bridge ops. The link keeps C3's deadlines
 *  unless `waitsOut` names the one the test means the renderer to miss. */
async function stack(o: { state?: Record<string, unknown>; config?: Record<string, unknown>; waitsOut?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'l-')), support = join(dir, 's');
  mkdirSync(support);
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ mute: false, ...o.config }));
  if (o.state) writeFileSync(join(support, 'state.json'), JSON.stringify(o.state));
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  const remembered = rememberedLooks(support, configPath);
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log, remembered, timeScale: o.waitsOut === undefined ? 1 : WAIT_OUT_SCALE });
  const looks = new AvatarLooks({ link, supportDir: support, configPath, log });
  looks.start();
  const agentd = fakeAgentd();
  const switcher = new CharacterSwitch(linkSwitchPorts({ link, supportDir: support, agentd, agentdRunning: () => true,
    restartAvatar: () => {}, renderable: () => true, known: () => true, log }));
  link.on((e) => { if (e.kind === 'character') switcher.avatar(e.event); });
  await link.start();
  link.rendererStarted();
  const ctx = { surface: 'main', routes, config: { path: configPath, supportDir: support }, agentd: null,
    supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restart: () => {}, avatar: () => ({ kind: 'running' }) },
    avatar: link, looks, switcher, library: { launched: 'aster', catalog: null }, log } as unknown as OpsContext;
  const ops = new Map([...Object.entries(avatarOps(ctx)), ...Object.entries(characterOps(ctx))]), page = new PageSession(() => {});
  const call = (op: string, ...args: unknown[]) => handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
  const avatars: LooksAvatar[] = [];
  const avatar = async () => {
    const a = new LooksAvatar(link, { waitsOut: o.waitsOut });
    avatars.push(a);
    assert.ok(await until(2, () => switcher.current === 'aster' && a.got.length > 0), lines.join('\n'));
    return a;
  };
  const done = () => {
    for (const a of avatars) a.close();
    link.stop();
    looks.stop();
    rmSync(dir, { recursive: true, force: true });
  };
  return { support, lines, link, switcher, agentd, call, avatar, done,
    config: () => JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown> };
}

test("a switch the renderer refuses, or does not answer, aborts agentd's prepared switch and keeps the character", async () => {
  const s = await stack({ state: { last_character: 'aster' }, waitsOut: 'set_character' });
  try {
    const a = await s.avatar();
    assert.deepEqual(await s.call('character.switchTo', 'cedar'), { ok: true, value: { ok: false, stage: 'avatar', reason: 'load_failed', detail: 'missing clip idle' } });
    a.ignore.add('set_character');
    assert.deepEqual(await s.call('character.switchTo', 'birch'), { ok: true, value: { ok: false, stage: 'avatar', reason: 'switch_timeout' } });
    assert.deepEqual(s.agentd.calls, ['POST /character/prepare cedar', 'POST /character/abort s-cedar', 'POST /character/prepare birch', 'POST /character/abort s-birch']);
    assert.deepEqual([s.switcher.current, readState(s.support).last_character], ['aster', 'aster']);
    // An answer after the timeout: she is put back on the current character.
    a.send({ type: 'character_changed', id: 'birch', ms: 9000 });
    assert.ok(await until(2, () => a.sent('set_character').at(-1)!.id === 'aster'), s.lines.join('\n'));
  } finally {
    s.done();
  }
});

test('an appearance or layer change the renderer does not answer fails, and what was remembered stays', async () => {
  const s = await stack({ state: { last_appearance: { aster: 'summer' }, hidden_layers: { aster: ['coat'] } }, waitsOut: 'set_appearance and set_layers' });
  try {
    const a = await s.avatar();
    a.ignore.add('set_appearance').add('set_layers');
    assert.equal((await s.call('avatar.setAppearance', 'default')).ok, false);
    assert.equal((await s.call('avatar.setLayers', 'aster', { hide: [], show: ['coat'] })).ok, false);
    const { last_appearance: appearance, hidden_layers: hidden } = readState(s.support);
    assert.deepEqual([appearance, hidden], [{ aster: 'summer' }, { aster: ['coat'] }]);
  } finally {
    s.done();
  }
});

test('layer switches clicked faster than the renderer answers are all applied', async () => {
  const s = await stack({ state: { hidden_layers: { aster: ['coat'] } } });
  try {
    const a = await s.avatar();
    const replies = await Promise.all([{ hide: [], show: ['coat'] }, { hide: ['coat'], show: [] }, { hide: [], show: ['coat'] }]
      .map((change) => s.call('avatar.setLayers', 'aster', change)));
    assert.deepEqual(replies.map((r) => r.ok), [true, true, true]);
    assert.deepEqual(a.hidden, []);
  } finally {
    s.done();
  }
});

test('her start neither sends nor drops stored mod settings, also of an outfit her package lacks; a set she takes is stored as she drew it', async () => {
  const stored = { default: { coat: 2 }, plain: { coat: 1 }, mod_waiting: { coat: 1 } };
  const s = await stack({ config: { mod_settings: { aster: stored } } });
  const a = new LooksAvatar(s.link, { hello: { appearances: [...APPEARANCES, { id: 'plain', name: '素' }] } });
  try {
    assert.ok(await until(2, () => s.switcher.current === 'aster' && a.got.length > 0), s.lines.join('\n'));
    await sleep(50);
    assert.deepEqual([a.sent('set_mod_settings'), storedModSettings(s.config(), 'aster')], [[], stored]);
    const set = (appearance: string) => s.call('avatar.modSettings.set', { character: 'aster', appearance, values: { coat: 1 } });
    assert.deepEqual(await set('summer'), { ok: true, value: { values: { coat: 1, color: 0 }, adjusted: [{ id: 'color', reason: 'defaulted' }] } });
    assert.equal((await set('plain')).ok, false);
    assert.equal(a.sent('set_mod_settings').length, 2);
    assert.deepEqual(await s.call('avatar.modSettings.get', { character: 'aster' }), { ok: true, value: { appearances: { ...stored, summer: { coat: 1, color: 0 } } } });
  } finally {
    a.close();
    s.done();
  }
});

test('one switch runs at a time; of the choices made meanwhile only the last follows', async () => {
  const sent: string[] = [];
  const sw = new CharacterSwitch({ agentdRunning: () => true, prepare: async (id: string) => ({ kind: 'prepared', switchId: id }), commit: async () => ({ kind: 'committed' }),
    readAgentd: async () => ({ character: 'a' }), setCharacter: (id: string) => (sent.push(id), true), persist: () => {}, renderable: () => true, known: () => true,
    log: () => {} } as unknown as SwitchPorts);
  sw.avatar({ kind: 'current', id: 'a' });
  for (const id of ['b', 'c', 'd']) sw.select(id);
  assert.ok(await until(1, () => sent.length === 1));
  sw.avatar({ kind: 'changed', id: 'b' });
  assert.ok(await until(1, () => sent.length === 2));
  sw.avatar({ kind: 'changed', id: 'd' });
  assert.ok(await until(1, () => !sw.busy && sw.current === 'd'));
  assert.deepEqual(sent, ['b', 'd']);
});

test('a switch sends her remembered looks and keeps the other state.json and config.json keys', async () => {
  const before = { last_display: { aster: 69733248 }, hidden_layers: { birch: ['hat'], aster: [] }, last_appearance: { birch: 'mod_1', aster: 'default' },
    window_scale: { birch: 1.25 }, last_character: 'aster' };
  const s = await stack({ state: before, config: { onboarding_done: true, mod_settings: { birch: { mod_1: { coat: 1 } } } } });
  try {
    const a = await s.avatar();
    assert.deepEqual(await s.call('character.switchTo', 'birch'), { ok: true, value: { ok: true } });
    assert.deepEqual(a.sent('set_character')[0], { v: 1, type: 'set_character', id: 'birch', appearance: 'mod_1', hidden_layers: ['hat'], mod_settings: { mod_1: { coat: 1 } } });
    const { last_character: last, last_appearance: _, ...kept } = readState(s.support);
    const { last_character: _a, last_appearance: _b, ...others } = before;
    assert.deepEqual([last, kept, s.config().onboarding_done], ['birch', others, true]);
  } finally {
    s.done();
  }
});

test('a config.json that does not parse is never written over: saveModSettings throws', async () => {
  const support = mkdtempSync(join(tmpdir(), 'looks-unreadable-'));
  try {
    const configPath = join(support, 'config.json'), bad = '{"services":{},';
    writeFileSync(configPath, bad);
    const receipt = { req: null, character: 'aster', appearance: 'summer', values: { coat: 1 }, adjusted: [] };
    const link = { currentCharacter: 'aster', setModSettings: async () => receipt } as unknown as LooksOptions['link'];
    const looks = new AvatarLooks({ link, supportDir: support, configPath, log: () => {} });
    await assert.rejects(looks.saveModSettings('aster', 'summer', { coat: 1 }));
    assert.equal(readFileSync(configPath, 'utf8'), bad);
    assert.deepEqual(looks.modSettings('aster'), {}, 'a read takes the unreadable file as empty');
  } finally {
    rmSync(support, { recursive: true, force: true });
  }
});

test('avatar.setActionSwitches: agentd answers each save, she gets the table it answered last, and a refusal of agentd is the page\'s', async () => {
  let table: Record<string, boolean> = { wave: true, idle: true };
  const mirrored: Record<string, boolean>[] = [];
  const avatar = { currentCharacter: 'aster', actions: async () => ({ switches: {}, actions: [{ id: 'wave', name: 'wave', section: 'idle', trigger: '', duration: 1, missing: null, required_reason: null }] }),
    saveSwitches: async (_character: string, switches: Record<string, boolean>) => { mirrored.push(switches); } };
  const agentd = { json: async (method: string, path: string, body?: { character_id: string; switches: Record<string, boolean> }) => {
    if (method === 'GET') return { status: 200, body: { switches: table, adjusted: [], clips: { wave: ['wave_start'] }, titles: { wave: '招手' } } };
    if (body!.switches.none !== undefined) return { status: 400, body: { error: 'unknown_action' } };
    assert.deepEqual([path, body!.character_id], ['/behavior/action_switches', 'aster']);
    await sleep(20);
    table = { ...table, ...body!.switches, idle: true };
    return { status: 200, body: { switches: table, adjusted: 'idle' in body!.switches ? [{ id: 'idle', reason: 'required' }] : [] } };
  } };
  const ops = new Map(Object.entries(avatarOps({ surface: 'main', routes, avatar, agentd, config: { path: join(tmpdir(), 'no-config.json') } } as unknown as OpsContext))), page = new PageSession(() => {});
  const call = (op: string, ...args: unknown[]) => handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
  const set = (...args: unknown[]) => call('avatar.setActionSwitches', ...args);
  const replies = await Promise.all([set('aster', { wave: false }), set('aster', { idle: false })]);
  assert.deepEqual(replies.map((r) => r.ok && r.value), [{ switches: { wave: false, idle: true }, adjusted: [] },
    { switches: { wave: false, idle: true }, adjusted: [{ id: 'idle', reason: 'required' }] }]);
  assert.deepEqual(mirrored.at(-1), { wave: false, idle: true });
  const listed = await call('avatar.actions');
  assert.deepEqual(listed.ok && (listed.value as { label: string; enabled: boolean; clips: string[] }[]).map((r) => [r.label, r.enabled, r.clips]), [['招手', false, ['wave_start']]]);
  const refused = await set('aster', { none: false });
  assert.equal(!refused.ok && refused.error.code, 'unknown_action');
  const switched = set('aster', { wave: true });
  avatar.currentCharacter = 'birch';
  assert.equal((await switched).ok, false, 'the change is not made for the character that came meanwhile');
  assert.deepEqual([table.wave, mirrored.length], [false, 2]);
});

test('看向鼠标 among her motions and 注视鼠标指针 in the settings are one setting, for her and after a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'look-row-')), path = join(dir, 'config.json');
  const sent: unknown[] = [], told: string[][] = [];
  const row = { name: '', section: 'touch', trigger: '', duration: 0, missing: null, required_reason: null };
  const avatar = { currentCharacter: 'aster', on: () => () => {}, actions: async () => ({ switches: { look_cursor: true, drag_sway: true }, actions: [{ ...row, id: 'look_cursor' }, { ...row, id: 'drag_sway' }] }),
    saveSwitches: async (_character: string, switches: unknown) => { sent.push(switches); } };
  // agentd is not reached for them.
  const ops = registry(opsContext(dir, { avatar, settingsChanged: (keys: string[]) => told.push(keys) } as unknown as Partial<OpsContext>)), page = new PageSession(() => {});
  const call = (op: string, ...args: unknown[]) => handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
  const shown = async () => {
    const r = await call('avatar.actions');
    return r.ok && (r.value as { enabled: boolean }[]).map((a) => a.enabled);
  };
  try {
    writeFileSync(path, JSON.stringify({ look_at_cursor: false }));
    assert.deepEqual(await shown(), [false, true]);
    assert.deepEqual(await call('avatar.setActionSwitches', 'aster', { look_cursor: true }), { ok: true, value: { switches: { look_cursor: true }, adjusted: [] } });
    assert.deepEqual([JSON.parse(readFileSync(path, 'utf8')), told, sent], [{ look_at_cursor: true }, [['look_at_cursor']], [{ look_cursor: true }]]);
    assert.equal((await call('settings.save', { 'beh.mouse': false })).ok, true);
    assert.deepEqual([sent.at(-1), await shown()], [{ look_cursor: false }, [false, true]]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('跟随鼠标 switched off for a character before is off in the settings, and her motions keep their switches', () => {
  const config = { look_at_cursor: true, action_switches: { aster: { wave: false, look_cursor: false, drag_sway: true }, birch: { look_cursor: true } } };
  const next = foldSettingRows(config);
  assert.deepEqual(next, { look_at_cursor: false, action_switches: { aster: { wave: false } } });
  assert.equal(foldSettingRows(next!), null);
});
