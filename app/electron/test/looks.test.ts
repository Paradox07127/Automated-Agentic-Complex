// Switching the character and changing her looks against an in-test avatar on the host link, and what they remember.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { handle } from '../src/common/bridge.ts';
import type { C3Message } from '../src/common/c3.ts';
import type { WornModel } from '../src/common/config.ts';
import { type AppearanceOption, storedModSettings } from '../src/common/looks.ts';
import { PageSession } from '../src/common/page.ts';
import { CharacterSwitch, type SwitchPorts } from '../src/common/switch.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { AgentdClient } from '../src/main/agentd/client.ts';
import { looksCommands } from '../src/main/commands/looks.ts';
import { flushLogs } from '../src/main/log.ts';
import { avatarOps } from '../src/main/ops/avatar.ts';
import { characterOps } from '../src/main/ops/character.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import { forgetAppearance, readState } from '../src/main/placement/store.ts';
import { HostLink, LINK_TIMING } from '../src/main/renderer/link.ts';
import { AvatarLooks, linkSwitchPorts, type LooksOptions, rememberedLooks } from '../src/main/renderer/looks.ts';
import { FakeAvatar, linkEnd, WAIT_OUT_SCALE } from './fake-avatar.ts';
import { opsContext } from './ops-context.ts';
import { sleep, until } from './wait.ts';

const APPEARANCES = [{ id: 'default', name: '默认' }, { id: 'summer', name: '夏装', kind: 'imported' }];
const LAYERS = [{ id: 'weapon', name: '武器' }];

/** The mod switches of each appearance the fake draws, with their defaults. */
const MOD_TABLES: Record<string, Record<string, number>> = { default: { coat: 0 }, summer: { coat: 0, color: 0 } };

/** Answers as the Metal renderer does; types in `ignore` get no reply. */
class LooksAvatar extends FakeAvatar {
  character: string;
  appearance = 'default';
  appearances: AppearanceOption[] = APPEARANCES;
  hidden: string[] = [];
  readonly ignore = new Set<string>();

  constructor(link: HostLink, o: { hello?: Record<string, unknown>; waitsOut?: string } = {}) {
    super(link, o);
    this.character = 'aster';
    this.onReceive = (m) => this.answer(m);
    this.send({ type: 'hello', role: 'avatar', pid: 99, protocol: 3, character: 'aster', capabilities: ['actions'],
      ...this.looks(), ...o.hello });
  }

  private looks(): Record<string, unknown> {
    if (this.character !== 'aster' && this.character !== 'birch') return { appearance: 'default', appearances: [{ id: 'default', name: this.character }] };
    return { appearance: this.appearance, appearances: this.appearances, layers: LAYERS, hidden_layers: this.hidden };
  }

  private answer(m: C3Message): void {
    if (this.ignore.has(m.type)) return;
    if (m.type === 'set_character') {
      if (m.id === 'cedar') return this.send({ type: 'character_change_failed', req: m.req, id: m.id, reason: 'load_failed', detail: 'missing clip idle' });
      this.character = m.id as string;
      this.appearance = this.appearances.find((x) => x.id === m.appearance)?.id ?? 'default';
      this.hidden = Array.isArray(m.hidden_layers) ? m.hidden_layers as string[] : [];
      this.send({ type: 'character_changed', req: m.req, id: m.id, ms: 100, ...this.looks() });
    } else if (m.type === 'set_appearance') {
      this.appearance = m.id as string;
      this.send({ type: 'appearance_changed', req: m.req, id: m.id });
    } else if (m.type === 'set_layers') {
      const hidden = m.hidden as string[];
      this.hidden = hidden;
      this.send({ type: 'layers_changed', req: m.req, hidden });
    } else if (m.type === 'set_mod_settings') {
      const table = MOD_TABLES[m.appearance as string], values = m.values as Record<string, number>;
      if (!table || Object.keys(values).some((k) => !(k in table))) return this.send({ type: 'ack', req: m.req, ok: false, error: 'invalid' });
      this.send({ type: 'ack', req: m.req, ok: true });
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

/** agentd's routes a switch asks, as a fake that takes every character. */
function fakeAgentd() {
  const calls: string[] = [];
  const reply = (status: number, body: Record<string, unknown>) => ({ status, body });
  const respond = async (method: string, path: string, json?: unknown) => {
    const id = (json as Record<string, string> | undefined)?.id;
    calls.push(`${method} ${path}${id ? ` ${id}` : ''}`);
    if (path === '/state') return reply(200, { character: 'aster' });
    return reply(200, { ok: true, changed: true });
  };
  return { calls, json: respond };
}

/** A support dir and config.json, the host link, her looks, the switch and the bridge ops. The link keeps C3's deadlines
 *  unless `waitsOut` names the one the test means the renderer to miss. */
async function stack(o: { state?: Record<string, unknown>; config?: Record<string, unknown>; waitsOut?: string; worn?: WornModel[]; textOnly?: string; switches?: Awaited<ReturnType<LooksOptions['switchesOf']>> } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'l-')), support = join(dir, 's');
  mkdirSync(support);
  const configPath = join(dir, 'config.json');
  writeFileSync(configPath, JSON.stringify({ mute: false, ...o.config }));
  if (o.state) writeFileSync(join(support, 'state.json'), JSON.stringify(o.state));
  const lines: string[] = [];
  const log = (l: string) => lines.push(l);
  const remembered = rememberedLooks(support, configPath), worn = o.worn ?? [];
  const link = new HostLink({ ...linkEnd(dir), pid: 4242, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log, remembered, worn: { by: (id) => worn.find((w) => w.id === id)?.by ?? null, lost: (character) => forgetAppearance(support, character) }, timeScale: o.waitsOut === undefined ? 1 : WAIT_OUT_SCALE });
  const looks = new AvatarLooks({ link, supportDir: support, configPath, log, worn: (by) => worn.filter((w) => w.by === by), own: () => APPEARANCES,
    reload: () => switcher.reload(), held: () => switcher.held, turned: () => {}, switchesOf: async () => o.switches ?? null, garmentsChanged: () => {} });
  looks.start();
  const agentd = fakeAgentd();
  const switcher = new CharacterSwitch(linkSwitchPorts({ link, supportDir: support, agentd, agentdRunning: () => true,
    restartAvatar: () => { link.sendQuit('halt'); }, restartAgentd: () => {}, passOver: (id) => id, renderable: (id) => id !== o.textOnly, known: () => true, log }));
  link.on((e) => { if (e.kind === 'character') switcher.avatar(e.event); });
  await link.start();
  link.rendererStarted();
  const base = opsContext(dir), ctx = { ...base, config: { ...base.config, path: configPath, supportDir: support },
    avatar: link, looks, switcher, library: { ...base.library, launched: 'aster' }, log };
  const ops = new Map([...Object.entries(avatarOps(ctx)), ...Object.entries(characterOps(ctx))]), page = new PageSession(() => {});
  const call = (op: string, ...args: unknown[]) => handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
  const avatars: LooksAvatar[] = [];
  const avatar = async () => {
    const a = new LooksAvatar(link, { waitsOut: o.waitsOut });
    avatars.push(a);
    assert.ok(await until(2, () => switcher.current === 'aster' && a.got.length > 0), lines.join('\n'));
    return a;
  };
  const done = async () => {
    for (const a of avatars) a.close();
    link.stop();
    looks.stop();
    await flushLogs();
    rmSync(dir, { recursive: true, force: true });
  };
  return { support, lines, link, looks, switcher, agentd, call, avatar, done,
    config: () => JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown> };
}

test("a switch the renderer refuses, or does not answer, keeps the character and never reaches agentd", async () => {
  const s = await stack({ state: { last_character: 'aster' }, waitsOut: 'set_character' });
  try {
    const a = await s.avatar();
    assert.deepEqual(await s.call('character.switchTo', 'cedar'), { ok: true, value: { ok: false, stage: 'avatar', reason: 'load_failed', detail: 'missing clip idle' } });
    a.ignore.add('set_character');
    assert.deepEqual(await s.call('character.switchTo', 'birch'), { ok: true, value: { ok: false, stage: 'avatar', reason: 'switch_timeout' } });
    assert.deepEqual(s.agentd.calls, []);
    assert.deepEqual([s.switcher.current, readState(s.support).last_character], ['aster', 'aster']);
    // An answer after the timeout: she is put back on the current character.
    a.send({ type: 'character_changed', req: a.sent('set_character').at(-1)!.req, id: 'birch', ms: 9000 });
    assert.ok(await until(2, () => a.sent('set_character').at(-1)!.id === 'aster'), s.lines.join('\n'));
  } finally {
    await s.done();
  }
});

test('a switch to a text-only character lets the one on the desktop leave before the renderer quits', async () => {
  const s = await stack({ state: { last_character: 'aster' }, textOnly: 'birch' });
  try {
    const a = await s.avatar(), from = a.got.length;
    assert.deepEqual(await s.call('character.switchTo', 'birch'), { ok: true, value: { ok: true } });
    assert.ok(await until(2, () => a.sent('quit').length > 0), s.lines.join('\n'));
    assert.deepEqual(a.got.slice(from).filter((m) => ['set_visible', 'quit'].includes(m.type)).map((m) => [m.type, m.visible, m.leave]),
      [['set_visible', false, true], ['quit', undefined, undefined]]);
    assert.equal(s.link.hidden, false);
  } finally {
    await s.done();
  }
});

test('an appearance or weapon change the renderer does not answer fails, and what was remembered stays', async () => {
  const s = await stack({ state: { last_appearance: { aster: 'summer' }, hidden_layers: { aster: ['weapon'] } }, waitsOut: 'set_appearance and set_layers' });
  try {
    const a = await s.avatar();
    a.ignore.add('set_appearance').add('set_layers');
    assert.equal((await s.call('avatar.setAppearance', 'default')).ok, false);
    assert.equal((await s.call('avatar.setWeapon', 'aster', true)).ok, false);
    const { last_appearance: appearance, hidden_layers: hidden } = readState(s.support);
    assert.deepEqual([appearance, hidden], [{ aster: 'summer' }, { aster: ['weapon'] }]);
  } finally {
    await s.done();
  }
});

test('a late appearance change updates the wardrobe and the remembered look after timeout', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const supportDir = mkdtempSync(join(tmpdir(), 'looks-'));
  const link = new HostLink({ ...linkEnd(supportDir), pid: 1, build: { git: 't', version: 't' },
    fps: () => ({ userFps: 60, batteryLow: true }), log() {} });
  const looks = new AvatarLooks({ link, supportDir, configPath: join(supportDir, 'config.json'), log() {}, worn: () => [], own: () => [],
    reload: async () => {}, held: () => false, turned: () => {}, switchesOf: async () => null, garmentsChanged: () => {} });
  t.after(() => { looks.stop(); link.stop(); rmSync(supportDir, { recursive: true }); });
  const socket = new Socket(), sent: C3Message[] = [];
  socket.write = (line) => { sent.push(JSON.parse(String(line))); return true; };
  const reply = (m: Record<string, unknown>) => socket.emit('data', Buffer.from(JSON.stringify({ v: 1, ...m }) + '\n'));
  looks.start();
  link['accept'](socket);
  reply({ type: 'hello', role: 'avatar', pid: 2, protocol: 3, character: 'aster', capabilities: [], appearance: 'default', appearances: APPEARANCES });
  const change = link.sendSetAppearance('summer');
  const { req, id } = sent.at(-1)!;
  t.mock.timers.tick(LINK_TIMING.appearance * 1000);
  assert.equal(await change, 'timeout');
  reply({ type: 'appearance_changed', req, id });
  assert.deepEqual([link.currentAppearance, readState(supportDir).last_appearance], ['summer', { aster: 'summer' }]);
});

test('weapon switches clicked faster than the renderer answers are all applied', async () => {
  const s = await stack({ state: { hidden_layers: { aster: ['weapon'] } } });
  try {
    const a = await s.avatar();
    assert.ok(await until(2, () => s.link.hiddenLayers.includes('weapon')), 'her remembered look');
    const replies = await Promise.all([true, false, true].map((shown) => s.call('avatar.setWeapon', 'aster', shown)));
    assert.deepEqual(replies.map((r) => r.ok), [true, true, true]);
    assert.deepEqual(a.hidden, []);
  } finally {
    await s.done();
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
    await s.done();
  }
});

test('one switch runs at a time; of the choices made meanwhile only the last follows', async () => {
  const sent: string[] = [];
  const sw = new CharacterSwitch({ agentdRunning: () => true, setAgentdCharacter: async () => ({ kind: 'changed' }),
    readAgentd: async () => ({ character: 'a' }), setCharacter: (id: string) => (sent.push(id), true), persist: () => true, remembered: () => null, renderable: () => true, known: () => true,
    log: () => {} } as unknown as SwitchPorts);
  sw.avatar({ kind: 'current', id: 'a' });
  for (const id of ['b', 'c', 'd']) void sw.switchOutcome(id);
  assert.ok(await until(1, () => sent.length === 1));
  sw.avatar({ kind: 'changed', id: 'b' });
  assert.ok(await until(1, () => sent.length === 2));
  sw.avatar({ kind: 'changed', id: 'd' });
  assert.ok(await until(1, () => !sw.busy && sw.current === 'd'));
  assert.deepEqual(sent, ['b', 'd']);
});

test('a switch sends her remembered looks and keeps the other state.json and config.json keys', async () => {
  const before = { last_display: { aster: 69733248 }, hidden_layers: { birch: ['weapon'], aster: [] }, last_appearance: { birch: 'mod_1', aster: 'default' },
    window_scale: { birch: 1.25 }, last_character: 'aster' };
  const s = await stack({ state: before, config: { onboarding_done: true, mod_settings: { birch: { mod_1: { coat: 1 } } } } });
  try {
    const a = await s.avatar();
    assert.deepEqual(await s.call('character.switchTo', 'birch'), { ok: true, value: { ok: true } });
    assert.deepEqual(a.sent('set_character')[0], { v: 1, type: 'set_character', req: a.sent('set_character')[0]!.req, id: 'birch', appearance: 'mod_1', hidden_layers: ['weapon'], mod_settings: { mod_1: { coat: 1 } } });
    const { last_character: last, recent_characters: recent, last_appearance: _, ...kept } = readState(s.support);
    const { last_character: _a, last_appearance: _b, ...others } = before;
    assert.deepEqual([last, recent, kept, s.config().onboarding_done], ['birch', ['birch', 'aster'], others, true]);
  } finally {
    await s.done();
  }
});

test('a character is prepared in the look a switch to her asks for, and nothing else of the switch happens before it is confirmed', async () => {
  const s = await stack({ state: { hidden_layers: { birch: ['weapon'] }, last_appearance: { birch: 'mod_1' }, last_character: 'aster' }, textOnly: 'cedar',
    config: { mod_settings: { birch: { mod_1: { coat: 1 } } } } });
  try {
    const a = await s.avatar(), prepared = () => a.sent('prepare_character');
    assert.deepEqual(await s.call('character.prepare', 'birch'), { ok: true, value: null });
    assert.ok(await until(1, () => prepared().length === 1));
    assert.deepEqual([s.agentd.calls, s.switcher.current, readState(s.support).last_character, a.sent('set_character').length], [[], 'aster', 'aster', 0]);
    await s.call('character.switchTo', 'birch');
    const { req: _req, type: _type, ...look } = a.sent('set_character')[0]!, { type: _t, ...held } = prepared()[0]!;
    assert.deepEqual(held, look);
    // Not for one without a picture, nor for the one shown; each releases the last.
    for (const id of ['cedar', 'birch', null]) await s.call('character.prepare', id);
    assert.ok(await until(1, () => prepared().length === 4));
    assert.deepEqual(prepared().slice(1), Array(3).fill({ v: 1, type: 'prepare_character' }));
  } finally {
    await s.done();
  }
});

test("a model of the user's worn as a look is drawn in her place, and she stays who she is", async () => {
  const s = await stack({ config: { mod_settings: { aster: { default: { coat: 2 } } } }, worn: [{ id: 'robe', name: '袍子', by: 'aster' }] });
  try {
    const a = await s.avatar(), at = () => [s.link.currentCharacter, s.link.currentAppearance, s.link.dressed('aster'), s.switcher.current];
    assert.deepEqual(await s.call('avatar.setAppearance', 'robe'), { ok: true, value: null });
    const sent = a.sent('set_character').at(-1)!;
    assert.deepEqual(sent, { v: 1, type: 'set_character', req: sent.req, id: 'robe' });
    assert.deepEqual(at(), ['aster', 'robe', 'robe', 'aster']);
    assert.deepEqual([s.agentd.calls, readState(s.support).last_appearance], [[], { aster: 'robe' }]);
    a.send({ type: 'actions', character: 'robe', actions: [], switches: { wave: true } });
    assert.equal((await s.link.actions('aster')).character, 'aster');
    void s.link.saveSwitches('aster', { wave: false }).catch(() => {});
    assert.ok(await until(2, () => a.sent('set_action_switches').at(-1)?.character === 'robe'));
    assert.equal((await s.call('avatar.setAppearance', 'summer')).ok, true);
    assert.equal(a.sent('set_character').at(-1)!.id, 'aster');
    assert.deepEqual(at(), ['aster', 'summer', 'aster', 'aster']);
  } finally {
    await s.done();
  }
});

test('the switches of a model she wears are kept under its id and drawn on the one look its package has', async () => {
  const s = await stack({ config: { mod_settings: { aster: { default: { coat: 2 }, robe: { coat: 1 } } } }, worn: [{ id: 'robe', name: '袍子', by: 'aster' }] });
  try {
    const a = await s.avatar();
    assert.equal((await s.call('avatar.setAppearance', 'robe')).ok, true);
    assert.deepEqual(a.sent('set_character').at(-1)!.mod_settings, { default: { coat: 1 } });
    assert.deepEqual(await s.call('avatar.modSettings.set', { character: 'aster', appearance: 'robe', values: { coat: 0 } }), { ok: true, value: { values: { coat: 0 }, adjusted: [] } });
    const sent = a.sent('set_mod_settings').at(-1)!;
    assert.deepEqual([sent.character, sent.appearance, sent.values], ['robe', 'default', { coat: 0 }]);
    assert.deepEqual(s.config().mod_settings, { aster: { default: { coat: 2 }, robe: { coat: 0 } } });
  } finally {
    await s.done();
  }
});

test('a worn model that does not load leaves her in her own look, now and at the next start', async () => {
  const s = await stack({ worn: [{ id: 'cedar', name: '雪松', by: 'aster' }] });
  try {
    await s.avatar();
    assert.equal((await s.call('avatar.setAppearance', 'cedar')).ok, false);
    assert.deepEqual([s.link.currentCharacter, s.link.currentAppearance, s.switcher.busy], ['aster', 'default', false]);
    assert.deepEqual(readState(s.support).last_appearance, { aster: 'default' });
  } finally {
    await s.done();
  }
});

test('a look a new version of her package lacks is worn again once a version has it, unless she was dressed in another since', async () => {
  const s = await stack({ state: { last_appearance: { aster: 'summer' } } });
  try {
    const a = await s.avatar();
    // Each version loads as after an import; the renderer wears the default when it does not have the look asked for.
    const load = async (appearances: AppearanceOption[]) => {
      a.appearances = appearances;
      await s.switcher.reload();
      return [s.link.currentAppearance, readState(s.support).last_appearance];
    };
    const plain = APPEARANCES.filter((x) => x.id !== 'summer'), spare = { id: 'spare', name: '素' };
    assert.deepEqual(await load(APPEARANCES), ['summer', { aster: 'summer' }]);
    assert.deepEqual(await load(plain), ['default', { aster: 'summer' }]);
    assert.deepEqual(await load(APPEARANCES), ['summer', { aster: 'summer' }]);
    assert.deepEqual(await load([...plain, spare]), ['default', { aster: 'summer' }]);
    // Choosing the one she already wears in its place is a choice too.
    assert.equal((await s.call('avatar.setAppearance', 'default')).ok, true);
    assert.deepEqual(await load([...APPEARANCES, spare]), ['default', { aster: 'default' }]);
    assert.equal((await s.call('avatar.setAppearance', 'spare')).ok, true);
    assert.deepEqual(await load([...APPEARANCES, spare]), ['spare', { aster: 'spare' }]);
  } finally {
    await s.done();
  }
});

test('a mod switch or a value of one that a new version lacks is kept while she and the user set the others', async () => {
  const s = await stack({ config: { mod_settings: { aster: { summer: { coat: 1, color: 2, hood: 1 } } } } }), receipts: unknown[] = [];
  try {
    const a = await s.avatar();
    const hers = looksCommands({ looks: s.looks, link: s.link, log: () => {}, post: async (_path, body) => { receipts.push(body); return { status: 200 }; } });
    // The version without the third colour, then the one that has it again.
    for (const [coat, colors, sent] of [[0, [0, 1], { coat: 0 }], [1, [0, 1, 2], { coat: 1, color: 2 }], [0, [0, 1, 2], { coat: 0, color: 2 }]] as const) {
      const before = receipts.length;
      hers({ event: 'looks', id: '1', data: JSON.stringify({ request_id: '0', character: 'aster',
        mod_settings: { appearance: 'summer', values: { coat }, switches: { coat: [0, 1], color: colors } } }) });
      assert.ok(await until(2, () => receipts.length > before));
      assert.equal((receipts.at(-1) as { ok: boolean }).ok, true, JSON.stringify(receipts.at(-1)));
      assert.deepEqual(a.sent('set_mod_settings').at(-1)!.values, sent);
      assert.deepEqual(s.config().mod_settings, { aster: { summer: { coat, color: 2, hood: 1 } } });
    }
    assert.deepEqual(await s.call('avatar.modSettings.set', { character: 'aster', appearance: 'summer', values: { coat: 0, color: 1 } }),
      { ok: true, value: { values: { coat: 0, color: 1 }, adjusted: [] } });
    assert.deepEqual(s.config().mod_settings, { aster: { summer: { coat: 0, color: 1, hood: 1 } } });
  } finally {
    await s.done();
  }
});

test('全部穿回 turns back the switches a pull turned, leaves those the user turned, and dresses her', async () => {
  const two = [{ value: 0 }, { value: 1, hidden: true }], row = (id: string) => ({ id, name: id, default: 0, values: two });
  const s = await stack({ state: { last_appearance: { aster: 'summer' } }, config: { mod_settings: { aster: { summer: { hood: 1 } } } },
    switches: { default: { settings: [] }, summer: { settings: [row('coat'), row('color')], garments: { coat: 0, color: 0 } } } });
  try {
    const a = await s.avatar(), stored = () => (s.config().mod_settings as Record<string, Record<string, Record<string, number>>>).aster!.summer;
    assert.ok(await until(2, () => s.link.currentAppearance === 'summer' && s.looks.hasGarments), 'her look has garments');
    const pull = async (coat: number, color: number) => {
      a.send({ type: 'mod_settings', req: null, character: 'aster', appearance: 'summer', values: { coat, color }, turned: ['coat'] });
      assert.ok(await until(2, () => stored()?.coat === coat));
    };
    const set = (values: Record<string, number>) => s.call('avatar.modSettings.set', { character: 'aster', appearance: 'summer', values });
    await pull(1, 0);
    await set({ coat: 1, color: 1 });
    assert.deepEqual(await s.call('avatar.putOn'), { ok: true, value: null });
    assert.deepEqual([stored(), a.sent('put_on').length], [{ coat: 0, color: 1, hood: 1 }, 1]);
    await pull(1, 1);
    await set({ coat: 0, color: 1 });
    await set({ coat: 1, color: 1 });
    await s.call('avatar.putOn');
    assert.deepEqual([stored(), a.sent('put_on').length], [{ coat: 1, color: 1, hood: 1 }, 2]);
    await s.call('avatar.setAppearance', 'default');
    assert.equal(s.looks.hasGarments, false);
  } finally {
    await s.done();
  }
});

test('a choice is saved also when the switches kept for another version no longer all fit beside it; one that cannot be saved fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'looks-full-')), configPath = join(dir, 'config.json');
  try {
    const row = (name: string, n: number, value: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${name}_${i}`, value]));
    const link = { currentCharacter: 'aster', setModSettings: async (character: string, appearance: string, values: Record<string, number>) => ({ req: null, character, appearance, values, adjusted: [] }) };
    const looks = new AvatarLooks({ link: link as unknown as LooksOptions['link'], supportDir: dir, configPath, log: () => {}, worn: () => [], own: () => [], reload: async () => {}, held: () => false, turned: () => {}, switchesOf: async () => null, garmentsChanged: () => {} });
    const start = (sets: Record<string, Record<string, number>>) => writeFileSync(configPath, JSON.stringify({ mod_settings: { aster: sets } }));
    start({ summer: row('old', 10, 1) });
    await looks.saveModSettings('aster', 'summer', row('new', 60, 2));
    const kept = looks.modSettings('aster').summer!;
    assert.deepEqual([Object.keys(kept).length, Object.entries(kept).filter(([id]) => id.startsWith('new')).length], [64, 60]);
    // The sets of all her looks together nearly fill the one line the renderer takes.
    const wide = (name: string, n: number, value: number) => row(name + 'x'.repeat(24), n, value);
    const sets = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`look_${i}`, wide('a', 64, 1)]));
    start({ ...sets(30), summer: wide('a', 40, 1) });
    await looks.saveModSettings('aster', 'summer', wide('b', 24, 200));
    assert.equal(Object.values(looks.modSettings('aster').summer!).filter((value) => value === 200).length, 24);
    start(sets(31));
    await assert.rejects(looks.saveModSettings('aster', 'summer', wide('b', 64, 200)));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a config.json that does not parse is never written over: saveModSettings throws', async () => {
  const support = mkdtempSync(join(tmpdir(), 'looks-unreadable-'));
  try {
    const configPath = join(support, 'config.json'), bad = '{"services":{},';
    writeFileSync(configPath, bad);
    const receipt = { req: null, character: 'aster', appearance: 'summer', values: { coat: 1 }, adjusted: [] };
    const link = { currentCharacter: 'aster', setModSettings: async () => receipt } as unknown as LooksOptions['link'];
    const looks = new AvatarLooks({ link, supportDir: support, configPath, log: () => {}, worn: () => [], own: () => [], reload: async () => {}, held: () => false, turned: () => {}, switchesOf: async () => null, garmentsChanged: () => {} });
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
    saveMotionEdits: (_character: string, { switches }: { switches: Record<string, boolean> }) => { mirrored.push(switches); } };
  const agentd = { json: async (method: string, path: string, body?: { character_id: string; switches: Record<string, boolean> }) => {
    if (method === 'GET') return { status: 200, body: { switches: table, adjusted: [], clips: { wave: ['wave_start'] }, durations: {}, titles: { wave: '招手' } } };
    if (body!.switches.none !== undefined) return { status: 400, body: { error: 'unknown_action' } };
    assert.deepEqual([path, body!.character_id], ['/behavior/motion_edits', 'aster']);
    await sleep(20);
    table = { ...table, ...body!.switches, idle: true };
    return { status: 200, body: { switches: table, adjusted: 'idle' in body!.switches ? [{ key: 'idle', reason: 'required' }] : [] } };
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

test('鼠标视线跟随 and 拖动惯性 are in the settings only: her motions do not list them, and a save still reaches her', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'look-row-')), path = join(dir, 'config.json');
  const sent: unknown[] = [];
  const row = { name: '', section: 'touch', trigger: '', duration: 0, missing: null, required_reason: null };
  const avatar = { currentCharacter: 'aster', on: () => () => {}, actions: async () => ({ switches: { wave: true, look_cursor: true, drag_sway: true }, actions: ['wave', 'look_cursor', 'drag_sway'].map((id) => ({ ...row, id })) }),
    saveSwitches: async (_character: string, switches: unknown) => { sent.push(switches); } };
  const ops = registry(opsContext(dir, { avatar, agentd: new AgentdClient(join(dir, 'none.json')) } as unknown as Partial<OpsContext>)), page = new PageSession(() => {});
  const call = (op: string, ...args: unknown[]) => handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
  try {
    const listed = await call('avatar.actions');
    assert.deepEqual(listed.ok && (listed.value as { id: string }[]).map((a) => a.id), ['wave']);
    assert.equal((await call('settings.save', { 'beh.mouse': false, 'beh.inertia': false })).ok, true);
    assert.deepEqual([JSON.parse(readFileSync(path, 'utf8')), Object.assign({}, ...sent as object[])], [{ look_at_cursor: false, drag_inertia: false }, { look_cursor: false, drag_sway: false }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
