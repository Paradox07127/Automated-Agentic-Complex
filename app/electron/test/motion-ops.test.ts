// Changing her motions: what agentd and the renderer get, and what the page is told.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { handle } from '../src/common/bridge.ts';
import { ImportTracker } from '../src/common/import-state.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import type { AvatarHost } from '../src/main/ops/avatar.ts';
import { registry } from '../src/main/ops/index.ts';
import { ActionFailure } from '../src/main/renderer/link.ts';
import { Roster } from '../src/main/roster.ts';
import { opsContext, supervisor } from './ops-context.ts';

type Row = { id: string; action: string | null; travels: boolean };

/** Character `si` with an agentd that keeps her motion edits; `answer` is its next reply. */
async function shell(run: (f: { sent: [string, unknown][]; put: unknown[]; held: boolean[]; played: unknown[][]; library: Row[]; asked: unknown[][]; answer: { status: number; body: Record<string, unknown> } | null;
  call(op: string, ...args: unknown[]): Promise<unknown> }) => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'motion-')), held: boolean[] = [];
  const f = { sent: [] as [string, unknown][], put: [] as unknown[], held, played: [] as unknown[][], library: [] as Row[], asked: [] as unknown[][], answer: null as { status: number; body: Record<string, unknown> } | null };
  const switcher = { taken: false, held: false, current: 'si', imports: new ImportTracker(),
    hold: async <T>(body: (switchTo: () => Promise<never>) => Promise<T>) => {
      switcher.held = true;
      try { return await body(async () => assert.fail('unused')); } finally { switcher.held = false; }
    },
    switchOutcome: async () => assert.fail('unused'), prepare: () => assert.fail('unused'), reload: async () => void held.push(switcher.held) };
  const link = { hello: { capabilities: ['actions'] }, currentCharacter: 'si', dressed: (c: string) => c, on: () => () => {},
    playAction: async (...args: unknown[]) => void f.played.push(args),
    saveMotionEdits: (character: string, edits: unknown) => f.sent.push([character, edits]) } as unknown as AvatarHost;
  const ops = registry(opsContext(dir, { avatar: link, switcher,
    agentd: { json: async (method: string, path: string, body: unknown) => {
      if (path === '/state') return { status: 200, body: { character: 'si' } };
      if (path.startsWith('/motions/library')) {
        f.asked.push([method, path, ...(body === undefined ? [] : [body])]);
        return f.answer ?? (method === 'GET' ? { status: 200, body: { motions: f.library, recent_limit: 10 } } : method === 'POST' ? { status: 200, body: { accepted: false, reason: 'no_room' } }
          : { status: method === 'DELETE' ? 204 : 200, body: null });
      }
      if (method === 'PUT') f.put.push(body);
      return f.answer ?? { status: 200, body: EDITS };
    } } as never,
    supervisor: supervisor({}),
    library: { catalog: join(dir, 'library', 'current.json'), launched: '', hookCommand: '', roster: new Roster({ json: async () => ({ status: 503, body: null }) }), rosterChanged: () => {}, unloadable: () => null,
      runTool: async () => { held.push(switcher.held); return { last: '{"ok":true,"character":"si","version":"1.2.43"}', status: 0, stderr: '' }; } } }));
  const page = new PageSession(() => {});
  try {
    await run(Object.assign(f, {
      call: async (op: string, ...args: unknown[]) => {
        const reply = await handle('main', { mainFrame: true, origin: ORIGIN }, { op, args }, ops, page);
        return reply.ok ? reply.value : reply.error;
      } }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
const OVERRIDES = { pools: { 'session.thinking': [{ clip: 'A_think_start', weight: 2 }] }, blend_in: { A_think_start: 0.3 } };
const EDITS = { character_id: 'si', switches: { wave: false }, adjusted: [{ kind: 'pool', key: 'idle.t9', reason: 'unknown_pool' }], motion_overrides: OVERRIDES,
  links: { A_think_loop: { hold_seconds: 3 } }, chain_links: { A_think_loop: { hold_seconds: 3 }, A_gone: { next: 'A_wave' } }, clips: {}, durations: {}, titles: {} };

test('a chain played while her renderer stays away says that the connection is lost', async () => {
  const link = { hello: null, currentCharacter: 'si', on: () => () => {}, linked: async () => { throw new ActionFailure('failed', 'x'); } } as unknown as AvatarHost;
  const ops = registry(opsContext(tmpdir(), { avatar: link }));
  assert.deepEqual(await handle('main', { mainFrame: true, origin: ORIGIN }, { op: 'avatar.playChain', args: ['si', 'wave'] }, ops, new PageSession(() => {})),
    { ok: false, error: { code: 'failed', detail: '与角色的连接已断开' } });
});

test('a change of her pools, chains or switches goes to agentd and, from its answer, to the renderer, without a restart', async () => {
  const chain = { package_key: 'si@1.2.42#1', links: {}, edits: [{ op: 'set', clip: 'A_think_loop', hold: 3 }] };
  await shell(async (f) => {
    assert.deepEqual(await f.call('avatar.motionOverrides.set', 'si', 'si@1.2.42#1', OVERRIDES), { adjusted: EDITS.adjusted });
    assert.deepEqual(await f.call('avatar.motionChain.apply', { character: 'si', ...chain }), EDITS.chain_links);
    assert.deepEqual(await f.call('avatar.setActionSwitches', 'si', { wave: false }), { switches: { wave: false }, adjusted: [{ id: 'idle.t9', reason: 'unknown_pool' }] });
    assert.deepEqual(f.put, [{ character_id: 'si', motion_overrides: { package_key: 'si@1.2.42#1', ...OVERRIDES } }, { character_id: 'si', chain }, { character_id: 'si', switches: { wave: false } }]);
    assert.deepEqual([f.sent, f.held], [[['si', EDITS], ['si', EDITS], ['si', EDITS]], []]);
    assert.deepEqual(await f.call('avatar.motionOverrides.get', 'si'), OVERRIDES);
    assert.equal(f.sent.length, 3, 'a read sends nothing');
  });
});

test('a change agentd refuses, or for a character no longer current, is said and sent to no renderer', async () => {
  await shell(async (f) => {
    assert.equal((await f.call('avatar.motionOverrides.set', 'cedar', 'si@1.2.42#1', OVERRIDES) as { code: string }).code, 'character_changed');
    assert.deepEqual(f.put, []);
    f.answer = { status: 409, body: { error: 'chain_refused', detail: '[]' } };
    assert.deepEqual(await f.call('avatar.motionChain.apply', { character: 'si', package_key: 'si@1.2.42#1', edits: [] }), { code: 'chain_refused', detail: '[]' });
    f.answer = { status: 500, body: { error: 'not_stored', detail: 'x' } };
    for (const [op, ...args] of [['avatar.motionOverrides.set', 'si', 'si@1.2.42#1', OVERRIDES], ['avatar.setActionSwitches', 'si', { wave: false }]] as const) {
      assert.deepEqual(await f.call(op, ...args), { code: 'failed', detail: '无法写入动作设置文件' });
    }
    assert.deepEqual(f.sent, []);
  });
});

test('a new name for a motion loads nothing again', async () => {
  await shell(async (f) => {
    // `held` has one entry per tool run and one per load of her package.
    for (const [op, entries, ...args] of [['character.renameMotion', 1, '散步'], ['character.removeMotion', 3]] as const) {
      assert.equal((await f.call(op, 'si', 'bvh_walk', ...args) as { ok: boolean }).ok, true);
      assert.equal(f.held.length, entries);
    }
  });
});

test('a motion of hers in her table is renamed and deleted there and in her library, any other one only in the table', async () => {
  await shell(async (f) => {
    f.library = [{ id: 'gm-1', action: null, travels: false }, { id: 'gm-2', action: 'generated_wave', travels: false }];
    for (const [op, sent, ...args] of [['character.renameMotion', ['PUT', '/motions/library/gm-2', { title: '挥手' }], '挥手'],
      ['character.removeMotion', ['DELETE', '/motions/library/gm-2']]] as const) {
      f.asked.length = 0;
      assert.equal((await f.call(op, 'si', 'generated_wave', ...args) as { ok: boolean }).ok, true);
      assert.deepEqual(f.asked, [['GET', '/motions/library'], sent]);
      f.asked.length = 0;
      assert.equal((await f.call(op, 'si', 'generated_forgotten', ...args) as { ok: boolean }).ok, true);
      assert.equal((await f.call(op, 'si', 'bvh_walk', ...args) as { ok: boolean }).ok, true);
      assert.deepEqual(f.asked, [['GET', '/motions/library']]);
    }
  });
});

test('a motion of her table that walks is played by agentd along its way, and says why it is not', async () => {
  await shell(async (f) => {
    f.library = [{ id: 'gm-1', action: 'generated_walk', travels: true }, { id: 'gm-2', action: 'generated_wave', travels: false }];
    await f.call('avatar.playAction', 'generated_wave', 1);
    await f.call('avatar.playAction', 'generated_walk', 1, { loop: true });
    await f.call('avatar.playAction', 'bvh_walk', 1);
    assert.deepEqual(f.played, [['si', 'generated_wave', 1, false], ['si', 'generated_walk', 1, true], ['si', 'bvh_walk', 1, false]]);
    assert.deepEqual(await f.call('avatar.playAction', 'generated_walk', 1), { code: 'no_room', detail: '' });
    assert.deepEqual(await f.call('avatar.playChain', 'si', 'imported_generated_walk'), { code: 'no_room', detail: '' });
    f.played.length = 0;
    f.answer = { status: 503, body: { error: 'starting' } };
    assert.equal(await f.call('avatar.playAction', 'generated_wave', 1), null);
    assert.deepEqual(f.played, [['si', 'generated_wave', 1, false]]);
  });
});

test('a character switched to while her renderer is off is the one whose edits are read, not the one it showed last', async () => {
  const asked: string[] = [];
  const ops = registry(opsContext(tmpdir(), { avatar: { hello: null, currentCharacter: 'cedar', on: () => () => {} } as unknown as AvatarHost,
    switcher: { ...opsContext(tmpdir()).switcher, current: 'si' },
    agentd: { json: async (_method: string, path: string) => { asked.push(path); return { status: 200, body: EDITS }; } } as never }));
  assert.deepEqual(await handle('main', { mainFrame: true, origin: ORIGIN }, { op: 'avatar.motionOverrides.get', args: ['si'] }, ops, new PageSession(() => {})),
    { ok: true, value: OVERRIDES });
  assert.deepEqual(asked, ['/behavior/motion_edits?character_id=si']);
});
