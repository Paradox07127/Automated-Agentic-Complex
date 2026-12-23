import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type Handler, handle } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { coalescedRestart } from '../src/main/ops/supervisor.ts';
import { type OpsContext, registry } from '../src/main/ops/index.ts';
import { opsContext } from './ops-context.ts';

const sender = { mainFrame: true, origin: ORIGIN };

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'onboarding-'));
}

const context = (dir: string, extra: Partial<OpsContext> = {}) => opsContext(dir, { surface: 'onboarding', ...extra });

async function call(ops: ReadonlyMap<string, Handler<PageSession>>, op: string, args: unknown[] = [], page = new PageSession(() => {}),
  surface: 'main' | 'onboarding' = 'onboarding') {
  return handle(surface, sender, { op, args }, ops, page);
}

/** The guide over `config`; `ends`, `told` and `restarts` record what its ops did. */
function closing(dir: string, config: Record<string, unknown>) {
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
  const ends: boolean[] = [], told: string[][] = [];
  let restarts = 0;
  const ops = registry(context(dir, {
    settingsChanged: (keys) => { told.push(keys); },
    endOnboarding: (completed) => {
      assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).onboarding_done, true, 'marked before it ends');
      ends.push(completed);
    },
    supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, ...coalescedRestart(() => { restarts += 1; }, async () => ['task'], () => {}), avatar: () => ({ kind: 'stopped' }) },
  }));
  return { ops, ends, told, restarts: () => restarts, config: () => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) };
}

test('完成 and 跳过引导 keep the settings, mark the guide done and close it', async () => {
  const dir = tempDir();
  try {
    for (const completed of [true, false]) {
      const g = closing(dir, { mute: false, plugins: { light_ai: true } });
      assert.deepEqual(await call(g.ops, 'onboarding.finish', [completed]), { ok: true, value: null });
      assert.deepEqual(g.config(), { mute: false, onboarding_done: true, plugins: { light_ai: true } });
      assert.deepEqual([g.ends, g.restarts()], [[completed], 0]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('完成 that cannot write config.json keeps the guide open and says so', async () => {
  const dir = tempDir();
  try {
    const g = closing(dir, { mute: false });
    // The temporary file config.json is written through cannot be made.
    mkdirSync(join(dir, `config.json.${process.pid}.tmp`));
    assert.deepEqual(await call(g.ops, 'onboarding.finish', [true]),
      { ok: false, error: { code: 'failed', detail: '配置未能保存，请检查配置文件写入权限后重试' } });
    assert.deepEqual(g.ends, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the guide reads and saves the model service\'s address only: no other service and no command', async () => {
  const dir = tempDir();
  try {
    const voice = { mode: 'url', url: 'https://gpu-box:9888', command: [], cwd: '' };
    const g = closing(dir, { services: { tts_api: voice } });
    const ollama = { mode: 'url', url: 'http://127.0.0.1:11434/v1', command: [], cwd: '' };
    assert.deepEqual(await call(g.ops, 'services.save', ['llm', ollama]), { ok: true, value: { ok: true } });
    assert.deepEqual(await call(g.ops, 'services.read'), { ok: true, value: { llm: { mode: 'url', url: ollama.url } } },
      'the other services stay unread');
    assert.deepEqual(await call(g.ops, 'services.save', ['llm', { ...ollama, mode: 'off' }]), { ok: true, value: { ok: true } });
    for (const [id, record, detail] of [['tts_api', { ...voice, url: 'https://other:9888' }, 'tts_api'],
      ['llm', { ...ollama, mode: 'local', command: ['ollama', 'serve'] }, 'llm.mode'],
      ['llm', { ...ollama, command: ['sh', '-c', 'x'] }, 'llm.command'], ['llm', { ...ollama, cwd: '/Users/me/models' }, 'llm.cwd']] as const) {
      assert.deepEqual(await call(g.ops, 'services.save', [id, record]),
        { ok: false, error: { code: 'op_not_allowed', detail: `services.save ${detail}` } }, JSON.stringify(record));
    }
    for (const op of ['services.start', 'services.stop', 'services.restart']) {
      assert.deepEqual(await call(g.ops, op, ['llm']), { ok: false, error: { code: 'op_not_allowed', detail: op } });
    }
    assert.deepEqual(g.config().services, { tts_api: voice, llm: { ...ollama, mode: 'off' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an address typed in the guide replaces a saved local command, which the guide shows by its mode alone', async () => {
  const dir = tempDir();
  try {
    const local = { mode: 'local', url: 'http://127.0.0.1:11434/v1', command: ['ollama', 'serve'], cwd: '/Users/me/models' };
    const address = { mode: 'url', url: 'http://192.168.1.20:11434/v1', command: [], cwd: '' };
    const g = closing(dir, { services: { tts_api: 'not a record', llm: local } });
    assert.deepEqual(await call(g.ops, 'services.read'), { ok: true, value: { llm: { mode: 'local', url: local.url } } });
    assert.deepEqual(await call(g.ops, 'services.save', ['llm', address]), { ok: true, value: { ok: true } });
    assert.deepEqual(g.config().services, { tts_api: 'not a record', llm: address });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the guide saves only its own rows, at once, restarts agentd for a row the backend takes at start and tells the other windows', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = tempDir();
  try {
    const g = closing(dir, { plugins: { light_ai: false } });
    assert.deepEqual(await call(g.ops, 'settings.save', [{ 'plugins.light_ai': true }]), { ok: true, value: { restart: 'backend', values: { 'plugins.light_ai': true }, notApplied: [] } });
    assert.deepEqual(g.config(), { plugins: { light_ai: true } });
    t.mock.timers.tick(2000);
    assert.equal(g.restarts(), 1);
    assert.deepEqual(await call(g.ops, 'settings.save', [{ hk_ptt: '⌃⌥V' }]), { ok: true, value: { restart: 'none', values: { hk_ptt: '⌃⌥V' }, notApplied: [] } });
    t.mock.timers.tick(2000);
    assert.equal(g.restarts(), 1, 'a hot key needs no restart');
    assert.deepEqual(await call(g.ops, 'settings.save', [{ 'plugins.harness_bridge': true }]), { ok: true, value: { restart: 'backend', values: { 'plugins.harness_bridge': true }, notApplied: [] } });
    t.mock.timers.tick(2000);
    assert.equal(g.restarts(), 2, 'a local kernel the guide picks runs on the bridge');
    const tier = await call(g.ops, 'settings.save', [{ 'rnd.quality': 'low' }]) as { value: { restart: string; values: Record<string, unknown> } };
    assert.equal(tier.value.restart, 'avatar');
    assert.deepEqual([tier.value.values['rnd.quality'], tier.value.values['rnd.aa'], tier.value.values['rnd.bloom']], ['low', 'smaa', false]);
    assert.equal(g.config().render_quality, 'low');
    for (const id of ['plugins.computer_use', 'login', 'kernel']) {
      assert.deepEqual(await call(g.ops, 'settings.save', [{ mute: true, [id]: true }]),
        { ok: false, error: { code: 'op_not_allowed', detail: `settings.save ${id}` } });
    }
    assert.deepEqual([g.config().plugins, g.config().voice_hotkey, 'mute' in g.config()],
      [{ light_ai: true, harness_bridge: true }, 'control+option+v', false]);
    assert.equal(g.told.length, 4, 'refused saves tell no one');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
