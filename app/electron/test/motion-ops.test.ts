// Saving her motion settings, chains and names: what is stored, for whom, and what the page is told.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { handle } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import type { AvatarHost } from '../src/main/ops/avatar.ts';
import { registry } from '../src/main/ops/index.ts';
import { ActionFailure } from '../src/main/renderer/link.ts';
import { opsContext, supervisor } from './ops-context.ts';

const HOLD = { op: 'set', clip: 'A_think_loop', hold: 3 };
const CEDAR = { cedar: { pools: {}, blend_in: {} } };
const OVERRIDES = {
  pools: { 'session.thinking': [{ clip: 'A_think_start', weight: 2 }] },
  blend_in: { A_think_start: 0.3 },
};

/** Character `si` on a renderer that takes motion settings unless `refuses`. */
async function shell(run: (f: { dir: string; sent: unknown[]; held: boolean[]; refuses: { with: Error | null }; switcher: { busy: boolean; held: boolean };
  loaded(): void; call(op: string, ...args: unknown[]): Promise<unknown>; stored(): unknown }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'motion-')), config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ mute: false, motion_overrides: CEDAR }));
  let runs = 0;
  const hears = new Set<(e: unknown) => void>();
  const sent: unknown[] = [], held: boolean[] = [], refuses = { with: null as Error | null };
  const switcher = { busy: false, held: false, current: 'si', hold: () => ({ switchOutcome: async () => assert.fail('unused'), release: () => {} }), switchOutcome: async () => assert.fail('unused') };
  const link = { hello: { capabilities: ['actions', 'ack', 'motion_overrides'] }, currentCharacter: 'si', on: (heard: (e: unknown) => void) => { hears.add(heard); return () => hears.delete(heard); },
    setMotionOverrides: async (_character: string, overrides: unknown) => {
      sent.push(overrides);
      if (refuses.with) throw refuses.with;
      return { req: 1, character: 'si', applied: { chains: 0, pools: 1, blend_in: 1 }, adjusted: [], truncated: false };
    } } as unknown as AvatarHost;
  const ops = registry(opsContext(dir, { avatar: link, switcher,
    supervisor: supervisor({ restartAvatar: () => { held.push(switcher.held); Object.assign(link, { hello: { ...link.hello } }); } }),
    library: { catalog: join(dir, 'library', 'current.json'), launched: '', hookCommand: '', rosterChanged: () => {}, recoverRole: async () => null, unloadable: () => null,
      runTool: async () => { held.push(switcher.held); return { last: JSON.stringify({ ok: true, before: runs++ ? [HOLD] : [], after: [HOLD] }), status: 0, stderr: '' }; } } }));
  const page = new PageSession(() => {});
  try {
    await run({ dir, sent, held, refuses, switcher, loaded: () => { for (const heard of [...hears]) heard({ kind: 'character', event: { kind: 'current', id: 'si' } }); },
      call: async (op, ...args) => {
        const reply = await handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
        return reply.ok ? reply.value : reply.error.code;
      },
      stored: () => (JSON.parse(readFileSync(config, 'utf8')) as { motion_overrides: unknown }).motion_overrides });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a chain played while her renderer stays away says that the connection is lost', async () => {
  const link = { hello: null, currentCharacter: 'si', on: () => () => {}, linked: async () => { throw new ActionFailure('failed', 'x'); } } as unknown as AvatarHost;
  const ops = registry(opsContext(tmpdir(), { avatar: link }));
  assert.deepEqual(await handle('main', { mainFrame: true, origin: ORIGIN }, { op: 'avatar.playChain', args: ['si', { start: 'wave' }] }, ops, new PageSession(() => {})),
    { ok: false, error: { code: 'failed', detail: '与角色的连接已断开' } });
});

test('a motion save keeps the whole set beside the other characters\', sends it, and stays stored when she refuses it', async () => {
  await shell(async (f) => {
    assert.deepEqual(await f.call('avatar.motionOverrides.set', 'si', OVERRIDES), { applied: { pools: 1, blend_in: 1 }, adjusted: [] });
    assert.deepEqual(f.sent, [OVERRIDES]);
    assert.deepEqual(f.stored(), { ...CEDAR, si: { ...OVERRIDES, normal: 100 } });
    assert.deepEqual(await f.call('avatar.motionOverrides.get', 'si'), OVERRIDES);
    f.refuses.with = new ActionFailure('busy', '角色正忙');
    const next = { ...OVERRIDES, blend_in: {} };
    assert.equal(await f.call('avatar.motionOverrides.set', 'si', next), 'stored_not_applied');
    assert.deepEqual(f.stored(), { ...CEDAR, si: { ...next, normal: 100 } });
  });
});

test('a motion save for a character no longer current, or one that cannot be written, changes and sends nothing', async () => {
  await shell(async (f) => {
    assert.equal(await f.call('avatar.motionOverrides.set', 'cedar', OVERRIDES), 'character_changed');
    // The store writes this temporary file first.
    mkdirSync(join(f.dir, `config.json.${process.pid}.tmp`));
    assert.equal(await f.call('avatar.motionOverrides.set', 'si', OVERRIDES), 'not_stored');
    assert.deepEqual([f.stored(), f.sent], [CEDAR, []]);
  });
});

test('a set saved with the pack\'s own weights keeps its shares in the scale a motion is added at', async () => {
  await shell(async (f) => {
    writeFileSync(join(f.dir, 'config.json'), JSON.stringify({ motion_overrides: { si: { ...OVERRIDES, pools: { idle: [10, 20, 30].map((weight) => ({ clip: `A_${weight}`, weight })) } } } }));
    const scaled = { ...OVERRIDES, pools: { idle: [10, 20, 30].map((weight) => ({ clip: `A_${weight}`, weight: weight * 100 })) } };
    assert.deepEqual(await f.call('avatar.motionOverrides.get', 'si'), scaled);
    await f.call('avatar.motionOverrides.set', 'si', scaled);
    assert.deepEqual(await f.call('avatar.motionOverrides.get', 'si'), scaled);
  });
});

test('a chain edit leaves her on the desktop, no character switch runs while it rewrites her package, and no edit starts during a switch', async () => {
  const proposal = { schema: 'endfield-motion-chain-proposal/v1', character: 'si', package_key: 'si@1.2.42#1', edits: [HOLD] };
  await shell(async (f) => {
    assert.deepEqual(await f.call('avatar.motionChain.apply', proposal), { ok: true, before: [], after: [HOLD] });
    assert.deepEqual([f.held, f.switcher.held], [[true], false]);
    f.switcher.busy = true;
    assert.equal(await f.call('avatar.motionChain.apply', proposal), 'busy');
    assert.equal(f.held.length, 1);
  });
});

test('the edits her renderer started with are known until it loads her again', async () => {
  const proposal = { schema: 'endfield-motion-chain-proposal/v1', character: 'si', package_key: 'si@1.2.42#1', edits: [HOLD] };
  await shell(async (f) => {
    assert.equal(await f.call('avatar.motionChain.atStart'), null);
    await f.call('avatar.motionChain.apply', proposal);
    await f.call('avatar.motionChain.apply', proposal);
    assert.deepEqual(await f.call('avatar.motionChain.atStart'), []);
    f.loaded();
    assert.equal(await f.call('avatar.motionChain.atStart'), null);
  });
});

test('a new name for a motion restarts nothing', async () => {
  await shell(async (f) => {
    // `held` has one entry per tool run and one per restart.
    for (const [op, entries, ...args] of [['character.renameMotion', 1, '散步'], ['character.removeMotion', 3]] as const) {
      assert.equal((await f.call(op, 'si', 'bvh_walk', ...args) as { ok: boolean }).ok, true);
      assert.equal(f.held.length, entries);
    }
  });
});
