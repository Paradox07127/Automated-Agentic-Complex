// Saving her motion settings and chains: what is stored, for whom, and what the page is told.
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
import { opsContext } from './ops-context.ts';

const CEDAR = { cedar: { chains: {}, pools: {}, blend_in: {} } };
const OVERRIDES = {
  chains: { A_chain_start: false }, pools: { 'session.thinking': [{ clip: 'A_think_start', weight: 2 }] },
  blend_in: { A_think_start: 0.3 }, notes: { A_chain_start: '应该放在日常' },
};

/** Character `si` on a renderer that takes motion settings unless `refuses`. */
async function shell(run: (f: { dir: string; sent: unknown[]; held: boolean[]; refuses: { with: Error | null }; switcher: { busy: boolean; held: boolean };
  call(op: string, ...args: unknown[]): Promise<unknown>; stored(): unknown }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'motion-')), config = join(dir, 'config.json');
  writeFileSync(config, JSON.stringify({ mute: false, motion_overrides: CEDAR }));
  const sent: unknown[] = [], held: boolean[] = [], refuses = { with: null as Error | null };
  const switcher = { busy: false, held: false, current: null, hold: () => null, switchOutcome: async () => assert.fail('unused') };
  const link = { hello: { capabilities: ['actions', 'ack', 'motion_overrides'] }, companionCapabilities: ['actions', 'motion_overrides'], currentCharacter: 'si', on: () => () => {},
    setMotionOverrides: async (_character: string, overrides: unknown) => {
      sent.push(overrides);
      if (refuses.with) throw refuses.with;
      return { req: 1, character: 'si', applied: { chains: 1, pools: 1, blend_in: 1 }, adjusted: [], truncated: false };
    } } as unknown as AvatarHost;
  const ops = registry(opsContext(dir, { avatar: link, switcher,
    supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, restartSoon: () => {}, restart: () => {}, avatar: () => ({ kind: 'running' }),
      restartAvatar: () => { held.push(switcher.held); Object.assign(link, { hello: { ...link.hello } }); } },
    library: { catalog: join(dir, 'library', 'current.json'), launched: '', characterName: 'Si', hookCommand: '', rosterChanged: () => {},
      runTool: async () => { held.push(switcher.held); return { last: '{"ok":true,"character":"si","version":"1.2.43"}', status: 0, stderr: '' }; } } }));
  const page = new PageSession(() => {});
  try {
    await run({ dir, sent, held, refuses, switcher,
      call: async (op, ...args) => {
        const reply = await handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
        return reply.ok ? reply.value : reply.error.code;
      },
      stored: () => (JSON.parse(readFileSync(config, 'utf8')) as { motion_overrides: unknown }).motion_overrides });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('a motion save keeps the whole set with its notes beside the other characters\', sends it without them, and stays stored when she refuses it', async () => {
  await shell(async (f) => {
    const { notes: _, ...sent } = OVERRIDES;
    assert.deepEqual(await f.call('avatar.motionOverrides.set', 'si', OVERRIDES), { applied: { chains: 1, pools: 1, blend_in: 1 }, adjusted: [] });
    assert.deepEqual(f.sent, [sent]);
    assert.deepEqual(f.stored(), { ...CEDAR, si: OVERRIDES });
    assert.deepEqual(await f.call('avatar.motionOverrides.get', 'si'), OVERRIDES);
    f.refuses.with = new ActionFailure('busy', '角色正忙');
    const next = { ...OVERRIDES, chains: {} };
    assert.equal(await f.call('avatar.motionOverrides.set', 'si', next), 'stored_not_applied');
    assert.deepEqual(f.stored(), { ...CEDAR, si: next });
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

test('a motion save with a note too long or notes that are no table is refused whole, not cut', async () => {
  await shell(async (f) => {
    for (const notes of [{ A_chain_start: '长'.repeat(501) }, 'note', Object.fromEntries(Array.from({ length: 513 }, (_, i) => [`k${i}`, '']))]) {
      assert.equal(await f.call('avatar.motionOverrides.set', 'si', { ...OVERRIDES, notes }), 'invalid_args');
    }
    assert.equal(await f.call('avatar.motionOverrides.set', 'si', { ...OVERRIDES, more: {} }), 'invalid_args');
    assert.deepEqual([f.stored(), f.sent], [CEDAR, []]);
  });
});

test('no character switch runs while a chain edit rewrites her package and she restarts, and no edit starts during a switch', async () => {
  const proposal = { schema: 'endfield-motion-chain-proposal/v1', character: 'si', package_key: 'si@1.2.42#1', edits: [{ op: 'set', clip: 'A_think_loop', hold: 3 }] };
  await shell(async (f) => {
    assert.deepEqual(await f.call('avatar.motionChain.apply', proposal), { ok: true, character: 'si', version: '1.2.43' });
    assert.deepEqual([f.held, f.switcher.held], [[true, true], false]);
    f.switcher.busy = true;
    assert.equal(await f.call('avatar.motionChain.apply', proposal), 'busy');
    assert.equal(f.held.length, 2);
  });
});
