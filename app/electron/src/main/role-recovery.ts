import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { i18n } from '../common/i18n.ts';
import type { ChildState } from '../common/agentd.ts';
import type { AvatarHello } from '../common/c3.ts';
import type { Config } from '../common/config.ts';
import { asObject } from '../common/json.ts';
import type { ToolResult } from './ops/context.ts';

type StartupConfig = Pick<Config, 'characterCatalog' | 'damagedCharacters' | 'agentdDir'>;
/** character_tool.py with `args`. */
type RunCharacterTool = (args: string[]) => Promise<ToolResult>;

/** Whether `id` may start: false when the catalog or `character_tool startup` reports its package damaged; throws when the
 *  check does not finish. */
export async function verifyStartupRole(c: StartupConfig, id: string, run: RunCharacterTool): Promise<boolean> {
  const damaged = c.damagedCharacters?.includes(id) === true;
  if (c.characterCatalog === null || !existsSync(join(c.agentdDir, 'character_tool.py'))) return !damaged;
  const reply = await run(['startup', '--catalog', c.characterCatalog, '--character', id]);
  if (reply.status !== 0) throw new Error(reply.stderr || i18n.t('appMain:role.checkUnfinished'));
  const value = asObject(JSON.parse(reply.last))?.character;
  if (value === null) return false;
  if (value !== id) throw new Error(i18n.t('appMain:role.checkMismatch'));
  return !damaged;
}

/** The role the app starts without, waiting for recovery: `selected` when its package is damaged, else null. A check that
 *  does not finish leaves the catalog's verdict: a healthy install still starts. */
export async function blockedStartupRole(c: StartupConfig, selected: string, run: RunCharacterTool,
  log: (line: string) => void): Promise<string | null> {
  if (selected === '') return null;
  try {
    return await verifyStartupRole(c, selected, run) ? null : selected;
  } catch (error) {
    log(`character ${selected} startup check unknown: ${error instanceof Error ? error.message : String(error)}`);
    return c.damagedCharacters?.includes(selected) === true ? selected : null;
  }
}

interface Child {
  select(id: string | null): Promise<void>;
  state(): ChildState;
  pid(): number | undefined;
}

interface RecoveryPorts {
  backend: Child & { character(): Promise<string | null | undefined> };
  renderer: (Child & { hello(): AvatarHello | null }) | null;
  persist(): boolean;
  log(line: string): void;
}

type Failure = { ok: false; stage: 'prepare' | 'avatar'; reason: string };
type Ready = { ok: true; pid: number };
type Probe = Ready | Failure | undefined;
type Outcome = { ok: true; rendererReady: boolean } | Failure;

const fail = (stage: Failure['stage'], reason: string): Failure => ({ ok: false, stage, reason });

/** Activate one selected role while leaving the ready empty backend alone until the renderer has acknowledged it. */
export async function activateRoleFromEmpty(id: string, ports: RecoveryPorts,
  timing = { timeoutMs: 60_000, pollMs: 500, restoreMs: 10_000 }): Promise<Outcome> {
  const { backend, renderer } = ports;
  const deadline = performance.now() + timing.timeoutMs;
  let rendererStarted = false, backendStarted = false, committed = false;
  let stage: Failure['stage'] = 'prepare';

  // `limit` bounds the wait only: a probe always runs once more at the limit, and what it finds counts, so a stall of
  // this process never turns a child's answer into a timeout.
  async function until(probe: () => Probe | Promise<Probe>, limit = deadline): Promise<Probe> {
    for (;;) {
      const result = await probe();
      const remaining = limit - performance.now();
      if (result !== undefined || remaining <= 0) return result;
      await delay(Math.min(remaining, timing.pollMs));
    }
  }

  async function backendReady(character: string | null, previousPid?: number): Promise<Probe> {
    const state = backend.state();
    if (state.kind === 'portInUse') return fail('prepare', 'port_in_use');
    if (state.kind === 'failed') return fail('prepare', state.code ?? 'load_failed');
    const pid = backend.pid();
    if (state.kind !== 'running' || pid === undefined || pid === previousPid) return;
    const active = await backend.character().catch(() => undefined);
    if (active === character && backend.pid() === pid) return { ok: true, pid };
  }

  const previousHello = renderer?.hello();
  function rendererReady(): Probe {
    if (renderer === null) return;
    const state = renderer.state();
    if (state.kind === 'failed') return fail('avatar', state.code ?? 'load_failed');
    if (state.kind !== 'running') return;
    const hello = renderer.hello();
    if (hello === null || hello === previousHello || hello.pid !== renderer.pid()) return;
    if (hello.character !== id || hello.fallback !== undefined) return fail('avatar', 'wrong_character');
    return { ok: true, pid: hello.pid };
  }

  try {
    const empty = await until(() => backendReady(null));
    if (empty === undefined) return fail('prepare', 'switch_timeout');
    if (!empty.ok) return empty;
    let avatar: Ready | undefined;
    if (renderer !== null) {
      stage = 'avatar';
      rendererStarted = true;
      await renderer.select(id);
      const shown = await until(rendererReady);
      if (shown === undefined) return fail(stage, 'switch_timeout');
      if (!shown.ok) return shown;
      avatar = shown;
    }
    stage = 'prepare';
    backendStarted = true;
    await backend.select(id);
    const ready = await until(() => backendReady(id, empty.pid));
    if (ready === undefined) return fail(stage, 'switch_timeout');
    if (!ready.ok) return ready;
    if (avatar !== undefined) {
      const stillShown = rendererReady();
      if (stillShown?.ok !== true || stillShown.pid !== avatar.pid) {
        return stillShown?.ok === false ? stillShown : fail('avatar', 'load_failed');
      }
    }
    if (!ports.persist()) {
      ports.log(`character recovery ${id}: last character could not be saved`);
      return fail('prepare', 'load_failed');
    }
    committed = true;
    return { ok: true, rendererReady: avatar !== undefined };
  } catch (error) {
    ports.log(`character recovery ${id}: ${error instanceof Error ? error.message : String(error)}`);
    return fail(stage, 'load_failed');
  } finally {
    if (!committed && (rendererStarted || backendStarted)) {
      // These restore independent children. A renderer-only failure leaves the original PID and token in service.
      const restored = await Promise.allSettled([
        rendererStarted ? Promise.resolve().then(() => renderer!.select(null)) : undefined,
        backendStarted ? Promise.resolve().then(() => backend.select(null)).then(async () => {
          const ready = await until(() => backendReady(null), performance.now() + timing.restoreMs);
          if (ready?.ok !== true) throw new Error(ready?.reason ?? 'switch_timeout');
        }) : undefined,
      ]);
      for (const result of restored) if (result.status === 'rejected') {
        const error: unknown = result.reason;
        ports.log(`restore empty role state: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
}
