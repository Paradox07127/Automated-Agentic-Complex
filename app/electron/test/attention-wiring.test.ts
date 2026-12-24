// The attention sampler wired as index.ts wires it (src/main/attention/shell.ts), on a fake helper and a fake agentd.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mock, test } from 'node:test';
import { appKitY } from '../src/common/attention.ts';
import { DEFAULT_PLUGINS, shellPlan } from '../src/common/plugins.ts';
import { AxWatchMux } from '../src/main/attention/ax-watch.ts';
import { BlacklistFile } from '../src/main/attention/blacklist.ts';
import { shellAttention } from '../src/main/attention/shell.ts';
import { WorkspaceWatch } from '../src/main/helper/workspace.ts';
import { settle } from './wait.ts';
import type { FakeAnswer } from './fake-helper.ts';

/** agentd's `/user/coarse` answer the fake agentd gives. */
const ANSWER = { presence: 'present', stage: 'quiet', doing: 'other', absence: null, revision: 4, typing: true, paused: false };
/** The plan with screen awareness on: the beats go to agentd. */
const AWARE = shellPlan({ ...DEFAULT_PLUGINS, screen_awareness: true });

test('redact_sensitive and the blacklist file are read as saved at each beat', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'att-'));
  writeFileSync(join(dir, 'blacklist.json'), JSON.stringify({ mode: 'deny' }));
  const posts: Record<string, unknown>[] = [];
  const saved: Record<string, unknown> = { redact_sensitive: false };
  const helper = { request: async (op: string): Promise<FakeAnswer> => {
    if (op === 'attention.sample') {
      return { ok: true as const, result: { ts: Date.now() / 1000, idle_s: 1, locked: false, secure_input: false, mouse_window: null, focus_role: null,
        focus_window_role: null, focus_window_subrole: null, audio_clients: null, input_counters: null, input_idles: null, video_pids: null,
        front: { pid: 702, name: 'Mail', app_id: 'com.apple.mail',
          window: { window_id: 5, pid: 702, bounds: { x: 0, y: 0, width: 1, height: 1 }, title: 'From a.b@example.com' } } } };
    }
    return op === 'presence.watch' ? { ok: true as const, result: { watching: true } } : { ok: false as const, error: { code: 'unsupported', message: '' } };
  } };
  const sampler = shellAttention({ helper, workspace: new WorkspaceWatch(helper),
      axWatch: new AxWatchMux(helper), media: () => true, helperY: appKitY, blacklist: new BlacklistFile(join(dir, 'blacklist.json')), settings: () => saved, plan: () => AWARE,
    agentd: { json: async (_method, path, json) => {
      const window = path === '/user/coarse' && (json as Record<string, unknown>).window;
      if (window) posts.push(window as Record<string, unknown>);
      return { status: 200, body: path === '/user/coarse' ? ANSWER : {} };
    } },
    ownPids: () => [], userSpeaking: () => null, log: () => {}, onSystemPaused: () => {}, onSample: () => {}, onIntake: () => {},
    ownCaptureRecent: () => false });
  const title = () => (posts.at(-1)!.front as Record<string, unknown>).title;
  mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
  const beat = async () => {
    const before = posts.length;
    for (let s = 0; s < 5 && posts.length === before; s++) {
      mock.timers.tick(1000);
      await settle(20);
    }
    assert.ok(posts.length > before);
  };
  try {
    sampler!.helper(true);
    sampler!.agentd(true);
    await beat();
    assert.equal(title(), 'From a.b@example.com');
    saved.redact_sensitive = true;
    await beat();
    assert.equal(title(), 'From [已遮蔽:邮箱]');
    writeFileSync(join(dir, 'blacklist.json'), JSON.stringify({ mode: 'deny', bundle_ids: ['com.apple.mail'] }));
    await beat();
    assert.deepEqual(posts.at(-1)!.front, { app: '<hidden>' });
  } finally {
    sampler!.agentd(false);
    mock.timers.reset();
    rmSync(dir, { recursive: true, force: true });
  }
});

