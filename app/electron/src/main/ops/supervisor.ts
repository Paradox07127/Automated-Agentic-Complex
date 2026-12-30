// `supervisor.*`: restarts of agentd and the avatar renderer, and the usage of every process the app runs.
import { BridgeFailure } from '../../common/bridge.ts';
import { type ChildState, stateText } from '../../common/agentd.ts';
import type { AgentdApi } from '../../common/c6.ts';
import { sleep } from '../../common/sleep.ts';
import { NotSentError } from '../agentd/client.ts';
import type { PageOps, OpsContext } from './context.ts';
import type { HelperResults } from '../../common/ops.generated.ts';
import { RESTART_WAIT_MS, type RestartWait, SERVICE_IDS, type ServiceId } from '../../../../../protocol/ui-bridge/shell.mts';

/** No ui-runtime.json, or nothing on its port: agentd does not run. */
const gone = (e: unknown): boolean => e instanceof NotSentError
  && ['ENOENT', 'ECONNREFUSED'].includes((e.cause as NodeJS.ErrnoException | undefined)?.code ?? '');

/** What a restart of agentd would cut off now: nothing when it is gone, `service` when it does not say. */
export const cutOff = (agentd: Pick<AgentdApi, 'json'>): Promise<RestartWait[]> =>
  agentd.json('GET', '/running').then((r) => (r.status === 200 ? r.body?.running ?? [] : ['service']) as RestartWait[],
    (e: unknown) => (gone(e) ? [] : ['service']));

/** Questions without an answer, up to 5 s each and 1 s apart, after which agentd hangs. */
const UNANSWERED = 5;

/** `restart` runs at once; `restartSoon` runs it once calls to `restartSoon` pause for 0.3 s and, unless `now`, nothing in agentd
 *  is left that it would cut off (`running`, asked again each second). A `restart` takes a pending `restartSoon` with it. One per
 *  app: every window's saves share it. `full` is false for a restart `restartSoon` runs, which leaves unchanged services
 *  running. `shown` gets what it was asked for, the saved rows or a component, until `over` (agentd runs again or cannot), and
 *  what it waits for. */
export function coalescedRestart(run: (full: boolean) => void, running: () => Promise<RestartWait[]>, shown: (what: string[], waits: RestartWait[]) => void):
{ restart(): void; restartSoon(what: string[], now?: boolean): void; over(kind: string): void } {
  let timer: ReturnType<typeof setTimeout> | undefined, asked: string[] = [], waits: RestartWait[] = [], unanswered = 0;
  const restart = (full: boolean) => {
    clearTimeout(timer);
    timer = undefined;
    unanswered = 0;
    shown(asked, waits = []);
    run(full);
  };
  const due = async () => {
    const mine = timer, found = await running();
    // Asked again or restarted meanwhile.
    if (mine !== timer) return;
    unanswered = found.includes('service') ? unanswered + 1 : 0;
    if (found.every((what) => what === 'service' && unanswered >= UNANSWERED)) return restart(false);
    shown(asked, waits = found);
    timer = setTimeout(due, 1000);
  };
  return { restart: () => restart(true),
    restartSoon: (what, now = false) => {
      asked = [...new Set([...asked, ...what])];
      shown(asked, waits);
      clearTimeout(timer);
      timer = setTimeout(now ? () => restart(false) : due, 300);
    },
    over: (kind) => {
      if (timer === undefined && ['running', 'failed', 'portInUse'].includes(kind)) shown(asked = [], waits);
    },
  };
}

/** `voice` is agentd's gsv_server, `voiceText` its text sidecar. */
type ProcessChild = 'agentd' | 'avatar' | ServiceId | 'voice' | 'voiceText';
type UsagePorts = Pick<OpsContext, 'supervisor' | 'services' | 'voicePids' | 'helper'>;

/** The pids of agentd, the renderer, the services' processes and the voice engine's processes agentd names. */
async function supervised(ctx: UsagePorts): Promise<[ProcessChild, number | null | undefined][]> {
  const voice = await ctx.voicePids();
  return [['agentd', ctx.supervisor.pid()], ['avatar', ctx.supervisor.avatarPid()],
    ...SERVICE_IDS.map((id): [ProcessChild, number | null | undefined] => [id, ctx.services.view(id).pid]),
    ['voice', voice?.server], ['voiceText', voice?.sidecar]];
}

interface ProcessReading { at: number; cpuPercent: number | null; memoryMB: number | null }

type NativeUsage = HelperResults['system.usage'];

const HISTORY_EVERY_MS = 10_000;
const HISTORY_KEEP = 180;

/** One sample for all windows, taken only when one asks. CPU deltas belong to individual processes: an exiting child must not
 *  subtract its lifetime from its siblings. */
export class ProcessHistory {
  private previous?: NativeUsage;
  private pending?: ReturnType<ProcessHistory['sample']>;
  private readonly history = new Map<ProcessChild, ProcessReading[]>();
  private lastSample = 0;

  /** Each process's readings of the last 30 minutes, oldest first. */
  all(): Partial<Record<ProcessChild, ProcessReading[]>> {
    const cutoff = Date.now() - HISTORY_KEEP * HISTORY_EVERY_MS;
    return Object.fromEntries([...this.history].map(([child, rows]) => [child, rows.filter((row) => row.at > cutoff)]));
  }

  read(ctx: UsagePorts) {
    this.pending ??= this.sample(ctx).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private async sample(ctx: UsagePorts) {
    const roots = new Map<number, ProcessChild | 'shell'>([[process.pid, 'shell']]);
    for (const [child, pid] of await supervised(ctx)) if (pid != null && !roots.has(pid)) roots.set(pid, child);
    const reply = await ctx.helper.request('system.usage', { pids: [...roots.keys()] });
    if (reply.ok) return this.record(reply.result, roots);
    this.previous = undefined;
    throw new BridgeFailure('op_failed', reply.error.code);
  }

  private record(r: NativeUsage, roots: Map<number, ProcessChild | 'shell'>) {
    // A page resumed after a long gap has no recent interval to show.
    const before = this.previous && r.at_ns - this.previous.at_ns <= HISTORY_EVERY_MS * 1e6 ? this.previous : undefined;
    this.previous = r;
    const span = before ? r.cpu_total_ns - before.cpu_total_ns : 0;
    const prior = new Map(before?.usage.map((p) => [p.pid, p]));
    const at = Date.now();
    const latest = new Map<ProcessChild, ProcessReading>();
    const parts = r.usage.flatMap((u) => {
      const id = roots.get(u.root_pid);
      if (!id) return [];
      const old = prior.get(u.pid);
      const cpuPercent = old && old.name === u.name && old.root_pid === u.root_pid && span > 0 && u.cpu_time_ns >= old.cpu_time_ns
        ? (u.cpu_time_ns - old.cpu_time_ns) / span * 100 : null;
      if (id !== 'shell') {
        const row = latest.get(id) ?? { at, memoryMB: 0, cpuPercent: null };
        row.memoryMB = (row.memoryMB ?? 0) + u.memory_bytes / 2 ** 20;
        if (cpuPercent !== null) row.cpuPercent = (row.cpuPercent ?? 0) + cpuPercent;
        latest.set(id, row);
      }
      return [{ id, pid: u.pid, rootPid: u.root_pid, parentPid: u.parent_pid, name: u.name, cpuPercent,
        memoryBytes: u.memory_bytes, gpuPercent: before ? u.gpu_percent : null, gpuMemoryBytes: u.gpu_memory_bytes }];
    });
    if (at - this.lastSample >= HISTORY_EVERY_MS) {
      this.lastSample = at;
      const past = this.all();
      for (const child of new Set([...this.history.keys(), ...latest.keys()]))
        this.history.set(child, [...(past[child] ?? []), latest.get(child) ?? { at, cpuPercent: null, memoryMB: null }]);
    }
    return {
      atNs: r.at_ns, cpuBusyNs: r.cpu_busy_ns, cpuTotalNs: r.cpu_total_ns, memoryTotalBytes: r.memory_total_bytes, memoryUsedBytes: r.memory_used_bytes,
      gpu: r.gpu && { busyPercent: r.gpu.busy_percent, appPercent: before ? r.gpu.app_percent : null, memoryTotalBytes: r.gpu.memory_total_bytes, memoryUsedBytes: r.gpu.memory_used_bytes },
      parts,
    };
  }
}

/** `restart`s a child and resolves once it runs as a new process; rejects when it fails to start, or after RESTART_WAIT_MS. */
async function back(state: () => ChildState, pid: () => number | undefined, restart: () => void): Promise<null> {
  const before = pid();
  restart();
  for (const end = performance.now() + RESTART_WAIT_MS; performance.now() < end; await sleep(100)) {
    const now = state();
    if (now.kind === 'running' && pid() !== before) return null;
    if (now.kind === 'failed' || now.kind === 'portInUse') throw new BridgeFailure('op_failed', stateText(now));
  }
  throw new BridgeFailure('op_failed', 'timeout');
}

export function supervisorOps(ctx: OpsContext): PageOps {
  const history = ctx.processHistory;
  return {
    'supervisor.state': () => history.all(),
    'supervisor.usage': () => history.read(ctx),
    'supervisor.restart': async ([target]) => {
      const s = ctx.supervisor;
      if (target === 'agentd') return back(s.state, s.pid, () => s.restart());
      // Stopped, she has nothing to draw: she is hidden, or has no picture.
      if (s.avatar().kind === 'stopped') {
        s.restartAvatar();
        return null;
      }
      return back(s.avatar, s.avatarPid, () => s.restartAvatar());
    },
  };
}
