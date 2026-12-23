import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type Handler, handle } from '../src/common/bridge.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import type { OnboardingDestination } from '../src/main/onboarding/window.ts';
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

/** The guide over `config`; `complete` walks to its closing screen first; `ends`, `restarts` and `quick` count what its end did. */
function closing(dir: string, config: Record<string, unknown>) {
  writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
  const ends: (OnboardingDestination | null)[] = [];
  const told: string[][] = [];
  const greets: (OnboardingDestination | null)[] = [];
  let restarts = 0, quick = 0;
  const ops = registry(context(dir, {
    settingsChanged: (keys) => { told.push(keys); },
    endOnboarding: (destination) => {
      assert.equal(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).onboarding_done, true, 'marked before it ends');
      ends.push(destination);
    },
    openQuickInput: () => { quick += 1; },
    greet: (destination) => { greets.push(destination); },
    supervisor: { state: () => ({ kind: 'running' }), pid: () => 1, ...coalescedRestart(() => { restarts += 1; }), avatar: () => ({ kind: 'stopped' }) },
  }));
  const complete = async (...args: unknown[]) => {
    for (let i = 0; i < 3; i += 1) assert.ok((await call(ops, 'onboarding.advance')).ok);
    return call(ops, 'onboarding.complete', args);
  };
  return { ops, ends, told, complete, restarts: () => restarts, quick: () => quick, greets: () => greets,
    config: () => JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')) };
}

const stateOf = (reply: Awaited<ReturnType<typeof call>>) => {
  assert.ok(reply.ok);
  return reply.value as { step: number; done: boolean; canAdvance: boolean; steps: { id: number; title: string; result: string }[] };
};

test('完成 stores only onboarding_done, closes the guide and has her greet; 和她说句话 opens 快速输入, 打开主窗口 the main window at 主页', async () => {
  const dir = tempDir();
  try {
    for (const [args, end, quick] of [[[], null, 0], [[{}], null, 0], [[{ destination: 'talk' }], 'talk', 1], [[{ destination: 'home' }], 'home', 0]] as const) {
      const g = closing(dir, { mute: false, plugins: { light_ai: true } });
      const reply = stateOf(await g.complete(...args));
      assert.equal(reply.done, true);
      assert.deepEqual(g.config(), { mute: false, onboarding_done: true, plugins: { light_ai: true } });
      assert.deepEqual([g.ends, g.quick(), g.restarts(), g.greets()], [[end], quick, 0, [end]], JSON.stringify(args));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('完成 that cannot write config.json keeps the guide open with the error', async () => {
  const dir = tempDir();
  try {
    const g = closing(dir, { mute: false });
    // The temporary file config.json is written through cannot be made.
    mkdirSync(join(dir, `config.json.${process.pid}.tmp`));
    const reply = await g.complete();
    assert.ok(reply.ok);
    assert.equal((reply.value as { completionError: string | null }).completionError, '配置未能保存，请检查配置文件写入权限后重试');
    assert.deepEqual([g.ends, g.restarts(), g.greets()], [[], 0, []]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the guide reads and saves the model service\'s address only: no other service, no command, ssh or start script', async () => {
  const dir = tempDir();
  try {
    const tts = { mode: 'url', url: 'https://gpu-box:9888', ssh_host: '', start_script: '', command: [], cwd: '' };
    const g = closing(dir, { services: { tts } });
    const ollama = { mode: 'url', url: 'http://127.0.0.1:11434/v1', ssh_host: '', start_script: '', command: [], cwd: '' };
    assert.deepEqual(await call(g.ops, 'services.save', ['llm', ollama]), { ok: true, value: { ok: true } });
    assert.deepEqual(await call(g.ops, 'services.read'), { ok: true, value: { llm: { mode: 'url', url: ollama.url } } },
      'the other services stay unread');
    assert.deepEqual(await call(g.ops, 'services.save', ['llm', { ...ollama, mode: 'off' }]), { ok: true, value: { ok: true } });
    for (const [id, record, detail] of [['tts', { ...tts, url: 'https://other:9888' }, 'tts'],
      ['llm', { ...ollama, mode: 'local', command: ['ollama', 'serve'] }, 'llm.mode'],
      ['llm', { ...ollama, mode: 'ssh', ssh_host: 'box', start_script: 'run.sh' }, 'llm.mode'],
      ['llm', { ...ollama, command: ['sh', '-c', 'x'] }, 'llm.command'], ['llm', { ...ollama, start_script: 'run.sh' }, 'llm.start_script'],
      ['llm', { ...ollama, ssh_host: 'box' }, 'llm.ssh_host'], ['llm', { ...ollama, cwd: '/Users/me/models' }, 'llm.cwd']] as const) {
      assert.deepEqual(await call(g.ops, 'services.save', [id, record]),
        { ok: false, error: { code: 'op_not_allowed', detail: `services.save ${detail}` } }, JSON.stringify(record));
    }
    for (const op of ['services.start', 'services.stop', 'services.restart']) {
      assert.deepEqual(await call(g.ops, op, ['llm']), { ok: false, error: { code: 'op_not_allowed', detail: op } });
    }
    assert.deepEqual(g.config().services, { tts, llm: { ...ollama, mode: 'off' } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the guide reads the model service as its mode and address only, past another service\'s bad record, and replaces no record that runs something', async () => {
  const dir = tempDir();
  try {
    const local = { mode: 'local', url: 'http://127.0.0.1:11434/v1', ssh_host: '', start_script: '', command: ['ollama', 'serve'], cwd: '/Users/me/models' };
    const ssh = { mode: 'ssh', url: 'http://127.0.0.1:11434/v1', ssh_host: 'gpu-box', start_script: 'serve.sh', command: [], cwd: '' };
    const address = { mode: 'url', url: 'http://127.0.0.1:11434/v1', ssh_host: '', start_script: '', command: [], cwd: '' };
    const main = registry(context(dir, { surface: 'main' }));
    for (const [llm, kept] of [[local, 'mode'], [ssh, 'mode'], ['not a record', 'unread']] as const) {
      const g = closing(dir, { services: { llm } });
      if (typeof llm !== 'string') {
        assert.deepEqual(await call(g.ops, 'services.read'), { ok: true, value: { llm: { mode: llm.mode, url: llm.url } } }, llm.mode);
        assert.deepEqual(((await call(main, 'services.read', [], undefined, 'main')) as { value: Record<string, unknown> }).value.llm, llm,
          'the main window reads the whole record');
      }
      assert.deepEqual(await call(g.ops, 'services.save', ['llm', address]),
        { ok: false, error: { code: 'op_not_allowed', detail: `services.save llm kept ${kept}` } }, JSON.stringify(llm));
      assert.deepEqual(g.config().services, { llm }, 'left as it was');
    }
    const bad = closing(dir, { services: { tts: 'not a record', llm: address } });
    assert.deepEqual(await call(bad.ops, 'services.read'), { ok: true, value: { llm: { mode: 'url', url: address.url } } });
    assert.equal((await call(main, 'services.read', [], undefined, 'main') as { error?: { code: string } }).error?.code, 'invalid_record');
    const g = closing(dir, { services: { llm: address } });
    const moved = { ...address, url: 'http://192.168.1.20:11434/v1' };
    assert.deepEqual(await call(g.ops, 'services.save', ['llm', moved]), { ok: true, value: { ok: true } }, 'an address record is replaced');
    assert.deepEqual(g.config().services.llm, moved);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the guide saves only its own rows, at once, restarts agentd for a row the backend takes at start and tells the other windows', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = tempDir();
  try {
    const g = closing(dir, { plugins: { light_ai: false } });
    assert.deepEqual(await call(g.ops, 'settings.save', [{ 'plugins.light_ai': true }]), { ok: true, value: { restart: 'backend', notApplied: [] } });
    assert.deepEqual(g.config(), { plugins: { light_ai: true } });
    t.mock.timers.tick(2000);
    assert.equal(g.restarts(), 1);
    assert.deepEqual(await call(g.ops, 'settings.save', [{ hk_ptt: '⌃⌥V' }]), { ok: true, value: { restart: 'none', notApplied: [] } });
    t.mock.timers.tick(2000);
    assert.equal(g.restarts(), 1, 'a hot key needs no restart');
    assert.deepEqual(await call(g.ops, 'settings.save', [{ 'plugins.harness_bridge': true }]), { ok: true, value: { restart: 'backend', notApplied: [] } });
    t.mock.timers.tick(2000);
    assert.equal(g.restarts(), 2, 'a local kernel the guide picks runs on the bridge');
    assert.deepEqual(await call(g.ops, 'settings.save', [{ 'rnd.quality': 'low' }]), { ok: true, value: { restart: 'avatar', notApplied: [] } });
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
