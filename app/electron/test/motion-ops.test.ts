import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { handle } from '../src/common/bridge.ts';
import type { ActionRow, Actions, AvatarHello, C3Message, MotionOverridesReceipt } from '../src/common/c3.ts';
import type { A2c } from '../src/common/c3.generated.ts';
import { silentSource } from '../src/common/feed.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { type AvatarHost } from '../src/main/ops/avatar.ts';
import type { ToolResult } from '../src/main/ops/context.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import { ActionFailure, type CommandResult, type LinkEvent, type MotionOverrides } from '../src/main/renderer/link.ts';
import { sleep } from './wait.ts';
import { ProcessHistory } from '../src/main/ops/supervisor.ts';

const ALL = ['actions', 'ack', 'action_loop', 'motion_overrides', 'play_chain'];
const row = (id: string, o: Partial<ActionRow> = {}): ActionRow =>
  ({ id, name: id, section: 'idle', duration: 10, trigger: '', required_reason: null, missing: null, ...o });

/** A handshaken renderer that lists `capabilities`; the test drives its receipts. */
class FakeLink implements AvatarHost {
  hello: AvatarHello | null;
  companionCapabilities = ['actions', 'motion_overrides', 'play_chain'];
  hidden = false;
  currentCharacter: string | null = 'si';
  currentAppearance = null;
  appearances = [];
  layers = [];
  hiddenLayers = [];
  lastStats = null;
  lastPipeline = null;
  lastPlacement = null;
  sent: C3Message[] = [];
  overrides: { character: string; overrides: MotionOverrides }[] = [];
  overridesReply: () => Promise<MotionOverridesReceipt> = async () => ({ req: 1, character: 'si', applied: { chains: 1, pools: 1, blend_in: 0 },
    adjusted: [{ kind: 'pool', key: 'session.thinking', reason: 'stance_mismatch' }], truncated: false });
  /** What playChain's `ack` says, and the `action_played` that follows an ok one. */
  chainAck: CommandResult = { ok: true };
  chainPlayed: { phase: A2c['action_played']['phase']; reason: string | null } | null = { phase: 'started', reason: null };
  private listeners = new Set<(e: LinkEvent) => void>();

  constructor(capabilities = ALL) {
    this.hello = { v: 1, type: 'hello', role: 'avatar', pid: 1, protocol: 1, capabilities };
  }

  setVisible() { return true; }
  stopSpeech() { return true; }
  /** Her action list: both list items, playable. */
  rows: ActionRow[] = [row('mmd_a'), row('mmd_b')];
  async actions(): Promise<Actions> { return { v: 1, type: 'actions', character: 'si', switches: {}, actions: this.rows }; }
  async playAction() {}
  /** Sends `stop_action` for the setlist's `playId`. */
  stopAction(playId?: string) {
    if (playId !== undefined) this.send({ v: 1, type: 'stop_action', play_id: playId });
  }
  async controlAction() {}
  setMotionOverrides(character: string, overrides: MotionOverrides): Promise<MotionOverridesReceipt> {
    this.overrides.push({ character, overrides });
    return this.overridesReply();
  }
  playChain(playId: string, character: string, start: string, speed?: number, onResult?: (r: CommandResult) => void): boolean {
    if (this.hello === null) return false;
    this.sent.push({ v: 1, type: 'play_chain', play_id: playId, character, start, speed });
    setTimeout(() => {
      onResult?.(this.chainAck);
      if (this.chainAck.ok && this.chainPlayed) this.played(playId, this.chainPlayed.phase, this.chainPlayed.reason);
    }, 5);
    return true;
  }
  send(m: C3Message): boolean {
    if (this.hello === null) return false;
    this.sent.push(m);
    return true;
  }
  private plays = 0;
  playListed(character: string, id: string, speed: number, loop: boolean): string | null {
    const m: C3Message = { v: 1, type: 'play_action', play_id: `p${++this.plays}`, character, id, speed };
    if (loop) m.loop = true;
    return this.send(m) ? m.play_id as string : null;
  }
  get linkKey() { return this; }
  on(listener: (e: LinkEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(e: LinkEvent): void {
    for (const l of [...this.listeners]) l(e);
  }
  played(playId: string, phase: A2c['action_played']['phase'], reason: string | null = null): void {
    this.emit({ kind: 'message', message: { v: 1, type: 'action_played', play_id: playId, id: 'x', phase, reason } });
  }
  /** The `play_id` of the last `play_action` sent. */
  get lastPlay(): string { return [...this.sent].reverse().find((m) => m.type === 'play_action')!.play_id as string; }
}

interface Fixture {
  dir: string; link: FakeLink | null; tool: string[][]; calls: string[]; ctx: OpsContext;
  switcher: { busy: boolean; held: boolean; current: string | null; switchOutcome(): Promise<never> };
  call(op: string, ...args: unknown[]): Promise<unknown>;
  config(): Record<string, unknown>;
  done(): void;
}

function fixture(o: { link?: FakeLink | null; config?: Record<string, unknown>; tool?: (args: string[]) => ToolResult } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'motion-'));
  writeFileSync(join(dir, 'config.json'), JSON.stringify(o.config ?? { mute: false }));
  const link = o.link === undefined ? new FakeLink() : o.link;
  const tool: string[][] = [], calls: string[] = [];
  const switcher = { busy: false, held: false, current: null, hold: () => assert.fail('unused'), switchOutcome: async () => assert.fail('unused') };
  const ctx: OpsContext = {
    platform: 'mac', feedSource: null, components: () => [], processHistory: new ProcessHistory(),
    surface: 'main', routes, config: { path: join(dir, 'config.json'), supportDir: dir, devResources: null }, agentd: null, store: null,
    diag: null, avatar: link, switcher,
    supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restartSoon: () => {}, restart: () => {}, avatar: () => ({ kind: 'running' }),
      restartAvatar: () => {
        calls.push(`restartAvatar held=${switcher.held}`);
        if (!link) return;
        const hello = link.hello;
        link.hello = null;
        setTimeout(() => { link.hello = hello; }, 150);
      } },
    library: { catalog: join(dir, 'library', 'current.json'), launched: '', characterName: 'Si', hookCommand: '',
      rosterChanged: () => {},
      runTool: async (script, args) => {
        const proposal = args[args.indexOf('--proposal') + 1]!;
        tool.push([script, ...args, readFileSync(proposal, 'utf8')]);
        calls.push(`tool held=${switcher.held}`);
        return o.tool ? o.tool(args) : { last: '', status: 1, stderr: 'no tool' };
      } },
    confirm: async () => true,
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} }, clipboard: { writeText: () => {} },
    dialog: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => true },
    app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource,
    log: (line) => calls.push(`log ${line}`),
  };
  const ops = registry(ctx), page = new PageSession(() => {});
  return {
    dir, link, tool, calls, switcher, ctx,
    call: async (op, ...args) => {
      const reply = await handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
      return reply.ok ? reply.value : { error: reply.error };
    },
    config: () => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) as Record<string, unknown>,
    done: () => rmSync(dir, { recursive: true, force: true }),
  };
}

const OVERRIDES = {
  chains: { A_chain_start: false }, pools: { 'session.thinking': [{ clip: 'A_think_start', weight: 2 }] },
  blend_in: { A_think_start: 0.3 }, notes: { A_chain_start: '应该放在日常' },
};
const err = (code: string, detail: string) => ({ error: { code, detail } });
const NOT_LISTED = '当前版本角色不支持动作设置';

test('avatar.motionOverrides.set stores the whole set with its notes, sends it without them and answers her receipt; get reads it back', async () => {
  const f = fixture({ config: { mute: false, motion_overrides: { cedar: { chains: {}, pools: {}, blend_in: {} } } } });
  try {
    assert.deepEqual(await f.call('avatar.motionOverrides.get', 'si'), { chains: {}, pools: {}, blend_in: {} });
    assert.deepEqual(await f.call('avatar.motionOverrides.set', 'si', OVERRIDES), { applied: { chains: 1, pools: 1, blend_in: 0 },
      adjusted: [{ kind: 'pool', key: 'session.thinking', reason: 'stance_mismatch' }] });
    const { notes: _, ...sent } = OVERRIDES;
    assert.deepEqual(f.link!.overrides, [{ character: 'si', overrides: sent }]);
    const config = f.config();
    assert.equal(config.mute, false);
    assert.deepEqual(config.motion_overrides, { cedar: { chains: {}, pools: {}, blend_in: {} }, si: OVERRIDES });
    assert.deepEqual(await f.call('avatar.motionOverrides.get', 'si'), OVERRIDES);
  } finally {
    f.done();
  }
});

test('avatar.motionOverrides.set: a renderer that does not list motion_overrides, or none connected, is stored_not_applied; the store stays', async () => {
  for (const link of [new FakeLink(['actions', 'ack', 'play_chain']), (() => { const l = new FakeLink(); l.hello = null; return l; })()]) {
    const f = fixture({ link });
    try {
      assert.deepEqual(await f.call('avatar.motionOverrides.set', 'si', OVERRIDES), err('stored_not_applied', NOT_LISTED));
      assert.deepEqual((f.config().motion_overrides as Record<string, unknown>).si, OVERRIDES);
      assert.deepEqual(link.overrides, []);
    } finally {
      f.done();
    }
  }
  const f = fixture({ link: null });
  try {
    assert.deepEqual(await f.call('avatar.motionOverrides.set', 'si', OVERRIDES), err('failed', '角色尚未连接（配置异常）'));
    assert.deepEqual(await f.call('avatar.motionOverrides.get', 'si'), err('failed', '角色尚未连接'), 'no character is current');
  } finally {
    f.done();
  }
});

test('avatar.motionOverrides.set: a renderer that is busy, refuses or does not answer in time is stored_not_applied; the store stays', async () => {
  for (const failure of [new ActionFailure('busy', '角色正忙'), new ActionFailure('refused', '角色拒绝'), new ActionFailure('failed', '超时')]) {
    const f = fixture();
    f.link!.overridesReply = () => Promise.reject(failure);
    try {
      assert.deepEqual(await f.call('avatar.motionOverrides.set', 'si', OVERRIDES), err('stored_not_applied', failure.message));
      assert.deepEqual((f.config().motion_overrides as Record<string, unknown>).si, OVERRIDES);
    } finally {
      f.done();
    }
  }
});

test('avatar.motionOverrides and playChain meant for a character no longer current are refused; the current one\'s set stays', async () => {
  const f = fixture({ config: { mute: false, motion_overrides: { si: OVERRIDES } } });
  try {
    const changed = err('character_changed', '当前角色已切换，本次修改未生效');
    assert.deepEqual(await f.call('avatar.motionOverrides.set', 'cedar', { chains: {}, pools: {}, blend_in: {} }), changed);
    assert.deepEqual((f.config().motion_overrides as Record<string, unknown>), { si: OVERRIDES });
    assert.deepEqual(f.link!.overrides, []);
    assert.deepEqual(await f.call('avatar.motionOverrides.get', 'cedar'), changed);
    assert.deepEqual(await f.call('avatar.playChain', 'cedar', { start: 'a' }), changed);
    assert.deepEqual(f.link!.sent, []);
    assert.deepEqual(await f.call('avatar.motionOverrides.get', ''), err('invalid_args', 'character id'));
  } finally {
    f.done();
  }
});

test('avatar.motionOverrides.set rejects when config.json cannot be written, and sends nothing', async () => {
  const f = fixture();
  try {
    // writeObject writes this temporary file first.
    mkdirSync(join(f.dir, `config.json.${process.pid}.tmp`));
    const reply = await f.call('avatar.motionOverrides.set', 'si', OVERRIDES) as { error?: { code: string } };
    assert.equal(reply.error?.code, 'not_stored');
    assert.deepEqual(f.link!.overrides, []);
  } finally {
    f.done();
  }
});

test('avatar.playChain: a rejected play takes its reason as the code, an ack error fails, a dropped link fails', async () => {
  const f = fixture();
  try {
    f.link!.chainPlayed = { phase: 'rejected', reason: 'busy' };
    assert.deepEqual(await f.call('avatar.playChain', 'si', { start: 'a' }), err('busy', '角色正在执行其他动作'));
    f.link!.chainAck = { ok: false, reason: 'invalid' };
    assert.deepEqual(await f.call('avatar.playChain', 'si', { start: 'a' }), err('failed', '角色不含该动作编排链'));
    f.link!.chainAck = { ok: false, reason: 'unsupported' };
    assert.deepEqual(await f.call('avatar.playChain', 'si', { start: 'a' }), err('not_implemented', NOT_LISTED));
    f.link!.chainAck = { ok: true };
    f.link!.chainPlayed = null;
    const pending = f.call('avatar.playChain', 'si', { start: 'a' });
    await sleep(20);
    f.link!.emit({ kind: 'lost', reason: 'eof' });
    assert.deepEqual(await pending, err('failed', '角色连接已断开'));
  } finally {
    f.done();
  }
});

const PROPOSAL = { schema: 'endfield-motion-chain-proposal/v1', character: 'si', package_key: 'si@1.2.42#1733550000000000000',
  edits: [{ op: 'set', clip: 'A_think_loop', hold: 3 }, { op: 'insert', chain: 'A_think_start', index: 1, clip: 'A_nod' }] };

test('avatar.motionChain.apply holds the switch while the tool runs and the renderer restarts, then answers the tool JSON', async () => {
  const applied = { ok: true, character: 'si', version: '1.2.43' };
  const f = fixture({ tool: () => ({ last: JSON.stringify(applied), status: 0, stderr: '' }) });
  try {
    assert.deepEqual(await f.call('avatar.motionChain.apply', { ...PROPOSAL, edits: [...PROPOSAL.edits, { op: 'restore' }] }),
      err('invalid_args', '{schema, character, package_key, edits: 1+ of set, replace, insert or blend, or a lone restore}'));
    assert.deepEqual(await f.call('avatar.motionChain.apply', { ...PROPOSAL, edits: [{ op: 'restore' }] }), applied);
    f.tool.length = f.calls.length = 0;
    assert.deepEqual(await f.call('avatar.motionChain.apply', PROPOSAL), applied);
    assert.equal(f.tool[0]!.includes('--check'), false);
    assert.deepEqual(f.calls, ['tool held=true', 'restartAvatar held=true']);
    assert.equal(f.switcher.held, false);
    assert.notEqual(f.link!.hello, null);
    f.switcher.busy = true;
    assert.deepEqual(await f.call('avatar.motionChain.apply', PROPOSAL), err('busy', '正在切换角色，或另一项导入尚未完成'));
  } finally {
    f.done();
  }
});

const LIST = { items: ['mmd_a', 'mmd_b'], loop: 'off', speed: 2 };

test('avatar.playPlaylist plays the one list of every character, skipping what she cannot play: not hers, missing or a move', async () => {
  const f = fixture({ config: { motion_playlist: { items: ['mmd_x', 'mmd_a', 'mmd_gone', 'mmd_walk', 'mmd_b'], loop: 'off', speed: 1 } } });
  try {
    f.link!.rows = [row('mmd_a'), row('mmd_b'), row('mmd_gone', { missing: 'clip' }), row('mmd_walk', { section: 'move' })];
    const ids = () => f.link!.sent.filter((m) => m.type === 'play_action').map((m) => m.id);
    assert.deepEqual(await f.call('avatar.playPlaylist'), { ok: true });
    assert.deepEqual(ids(), ['mmd_a']);
    assert.deepEqual(await f.call('avatar.playlistState'), { playing: true, index: 1, id: 'mmd_a' });
    f.link!.played(f.link!.lastPlay, 'completed');
    assert.deepEqual(ids(), ['mmd_a', 'mmd_b']);
    assert.deepEqual(await f.call('avatar.playlistState'), { playing: true, index: 4, id: 'mmd_b' });
    f.link!.played(f.link!.lastPlay, 'completed');
    assert.deepEqual(await f.call('avatar.playlistState'), { playing: false, index: null, id: null });
    assert.deepEqual(await f.call('avatar.playPlaylist', { start: 2 }), { ok: true });
    assert.deepEqual(ids(), ['mmd_a', 'mmd_b', 'mmd_b']);
    f.link!.rows = [row('mmd_a')];
    assert.deepEqual(await f.call('avatar.playPlaylist', { start: 2 }), { ok: false, reason: 'empty' });
    assert.equal(ids().length, 3);
  } finally {
    f.done();
  }
});

test('avatar.stopPlaylist stops the playing item; a loop of one plays it with loop; a character change ends the list', async () => {
  const f = fixture({ config: { motion_playlist: { ...LIST, loop: 'one' } } });
  try {
    assert.deepEqual(await f.call('avatar.stopPlaylist'), { ok: true });
    assert.deepEqual(await f.call('avatar.playPlaylist', { start: 1 }), { ok: true });
    assert.equal(f.link!.sent[0]!.loop, true);
    const playId = f.link!.lastPlay;
    assert.deepEqual(await f.call('avatar.stopPlaylist'), { ok: true });
    assert.deepEqual(f.link!.sent[1], { v: 1, type: 'stop_action', play_id: playId });
    assert.deepEqual(await f.call('avatar.playlistState'), { playing: false, index: null, id: null });
    assert.deepEqual(await f.call('avatar.playPlaylist'), { ok: true });
    f.link!.currentCharacter = 'cedar';
    assert.deepEqual(await f.call('avatar.playlistState'), { playing: false, index: null, id: null });
    f.link!.currentCharacter = 'si';
    f.link!.played(f.link!.lastPlay, 'completed');
    assert.equal(f.link!.sent.length, 3);
  } finally {
    f.done();
  }
});
