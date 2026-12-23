// `supervisor.*`: the supervised processes' states and restarts: agentd and the avatar renderer; the states also of the
// `ssh` and `local` services and of agentd's local voice engine.
import { i18n } from '../../common/i18n.ts';
import { stateText } from '../../common/agentd.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import type { SlotState } from '../../common/runtime.ts';
import type { Ops, OpsContext } from './context.ts';
import type { HelperResults } from '../../common/ops.generated.ts';
import { SERVICE_IDS, type ServiceId } from '../../../../../protocol/ui-bridge/shell.mts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';

/** `restart` runs at once; `restartSoon` runs it once calls to `restartSoon` pause for `ms`. A `restart` drops a pending
 *  `restartSoon`, so a page's saves and its 立即重启后台 restart agentd once. One per app: every window's saves share it.
 *  `full` is false for a settings save's restart (`restartSoon`, `restart(false)`), which leaves unchanged services running. */
export function coalescedRestart(run: (full: boolean) => void, ms = 800): { restart(full?: boolean): void; restartSoon(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const restart = (full = true) => { clearTimeout(timer); timer = undefined; run(full); };
  return { restart, restartSoon: () => { clearTimeout(timer); timer = setTimeout(() => restart(false), ms); } };
}

/** A slot's state as text, `external` included. */
export function slotText(state: SlotState): string {
  return state.kind === 'external' ? 'external' : stateText(state);
}

/** protocol.ts `ProcessState`; CPU and memory are null when unread. */
export function processState(state: SlotState, pid: number | undefined,
  usage: { cpuPercent: number | null; memoryMB: number | null } = { cpuPercent: null, memoryMB: null }): Record<string, unknown> {
  const cause = state.kind === 'backoff' || state.kind === 'failed' ? state : null;
  return { state: slotText(state), pid: pid ?? null, backoff: state.kind === 'backoff' ? state.seconds : null,
    code: cause?.code ?? null, detail: cause?.detail ?? null, cpuPercent: usage.cpuPercent, memoryMB: usage.memoryMB };
}

/** `voice` is agentd's gsv_server, `voiceText` its text sidecar. */
type ProcessChild = 'agentd' | 'avatar' | ServiceId | 'voice' | 'voiceText';
/** What ProcessHistory and supervisor.state read: OpsContext's processes and readers. */
interface UsagePorts {
  supervisor?: Pick<NonNullable<OpsContext['supervisor']>, 'state' | 'pid' | 'avatar' | 'avatarPid'> | null;
  services?: Pick<NonNullable<OpsContext['services']>, 'view'> | null;
  voicePids?: OpsContext['voicePids'];
  helper?: OpsContext['helper'];
}

/** agentd, the renderer, the services that have a state and the voice engine's processes agentd names, in supervisor.state's
 *  order. */
async function supervised(ctx: UsagePorts): Promise<[ProcessChild, SlotState, number | undefined][]> {
  const services = SERVICE_IDS.flatMap((id): [ProcessChild, SlotState, number | undefined][] => {
    const v = ctx.services?.view(id);
    return !v || v.state === null ? [] : [[id, v.state, v.pid ?? undefined]];
  });
  const pids = (await ctx.voicePids?.()) ?? null;
  const voice = ([['voice', pids?.server], ['voiceText', pids?.sidecar]] as const).flatMap(
    ([child, pid]): [ProcessChild, SlotState, number | undefined][] => (pid == null ? [] : [[child, { kind: 'running' }, pid]]));
  return [['agentd', ctx.supervisor?.state() ?? { kind: 'stopped' }, ctx.supervisor?.pid()],
    ['avatar', ctx.supervisor?.avatar() ?? { kind: 'stopped' }, ctx.supervisor?.avatarPid?.()], ...services, ...voice];
}

export interface ProcessReading { at: number; cpuPercent: number | null; memoryMB: number | null }

type NativeUsage = HelperResults['system.usage'];

const HISTORY_EVERY_MS = 10_000;
const HISTORY_KEEP = 180;

/** One sample for all windows. CPU deltas belong to individual processes: an exiting child must not subtract
 * its lifetime from its siblings. Keep history only on demand, without starting a background timer. */
export class ProcessHistory {
  private previous?: NativeUsage;
  private pending?: Promise<ReturnType<ProcessHistory['record']>>;
  private readonly history = new Map<ProcessChild, ProcessReading[]>();
  private readonly latest = new Map<ProcessChild, ProcessReading & { pid: number }>();
  private lastSample = 0;

  of(child: ProcessChild): ProcessReading[] {
    const cutoff = Date.now() - HISTORY_KEEP * HISTORY_EVERY_MS;
    return this.history.get(child)?.filter((row) => row.at > cutoff) ?? [];
  }

  current(child: ProcessChild, pid?: number) {
    const row = this.latest.get(child);
    return row && row.pid === pid && Date.now() - row.at < 5000 ? row : undefined;
  }

  read(ctx: UsagePorts) {
    if (this.pending) return this.pending;
    const helper = ctx.helper;
    if (!helper) throw new BridgeFailure('not_implemented', 'helper');
    const roots = new Map<number, ProcessChild | 'shell'>([[process.pid, 'shell']]);
    this.pending = supervised(ctx).then((children) => {
      for (const [child, , pid] of children) if (pid !== undefined && !roots.has(pid)) roots.set(pid, child);
      return helper.request('system.usage', { pids: [...roots.keys()] });
    }).then((reply) => {
      if (!reply.ok) throw new BridgeFailure('failed', reply.error.code);
      return this.record(reply.result, roots);
    }).catch((error: unknown) => {
      this.latest.clear();
      this.previous = undefined;
      throw error;
    }).finally(() => { this.pending = undefined; });
    return this.pending;
  }

  private record(r: NativeUsage, roots: Map<number, ProcessChild | 'shell'>) {
    // A page resumed after a long gap has no recent interval to show.
    const before = this.previous && r.at_ns - this.previous.at_ns <= HISTORY_EVERY_MS * 1e6 ? this.previous : undefined;
    this.previous = r;
    const span = before ? r.cpu_total_ns - before.cpu_total_ns : 0;
    const prior = new Map(before?.usage.map((p) => [p.pid, p]));
    const at = Date.now();
    this.latest.clear();
    const parts = r.usage.flatMap((u) => {
      const id = roots.get(u.root_pid);
      if (!id) return [];
      const old = prior.get(u.pid);
      const cpuPercent = old && old.name === u.name && old.root_pid === u.root_pid && span > 0 && u.cpu_time_ns >= old.cpu_time_ns
        ? (u.cpu_time_ns - old.cpu_time_ns) / span * 100 : null;
      if (id !== 'shell') {
        const row = this.latest.get(id) ?? { at, pid: u.root_pid, memoryMB: 0, cpuPercent: null };
        row.memoryMB = (row.memoryMB ?? 0) + u.memory_bytes / 2 ** 20;
        if (cpuPercent !== null) row.cpuPercent = (row.cpuPercent ?? 0) + cpuPercent;
        this.latest.set(id, row);
      }
      return [{ id, pid: u.pid, rootPid: u.root_pid, parentPid: u.parent_pid, name: u.name, cpuPercent,
        memoryBytes: u.memory_bytes, gpuPercent: before ? u.gpu_percent : null, gpuMemoryBytes: u.gpu_memory_bytes }];
    });
    if (at - this.lastSample >= HISTORY_EVERY_MS) {
      this.lastSample = at;
      for (const child of new Set([...this.history.keys(), ...this.latest.keys()])) {
        const row = this.latest.get(child);
        const recent = this.of(child);
        recent.push({ at, cpuPercent: row?.cpuPercent ?? null, memoryMB: row?.memoryMB ?? null });
        this.history.set(child, recent);
      }
    }
    return {
      atNs: r.at_ns, cpuBusyNs: r.cpu_busy_ns, cpuTotalNs: r.cpu_total_ns, memoryTotalBytes: r.memory_total_bytes, memoryUsedBytes: r.memory_used_bytes,
      gpu: r.gpu && { busyPercent: r.gpu.busy_percent, appPercent: before ? r.gpu.app_percent : null, memoryTotalBytes: r.gpu.memory_total_bytes, memoryUsedBytes: r.gpu.memory_used_bytes },
      parts,
    };
  }
}

export function supervisorOps(ctx: OpsContext): Ops {
  const history = ctx.processHistory;
  return {
    // `{ history: false }`: a page that has the readings already polls without them.
    'supervisor.state': async ([options]) => {
      const readings = asObject(options)?.history !== false;
      return Object.fromEntries((await supervised(ctx)).map(([child, state, pid]) =>
        [child, { ...processState(state, pid, history.current(child, pid)), ...(readings && { history: history.of(child) }) }]));
    },
    'supervisor.usage': () => history.read(ctx),
    'supervisor.restart': ([target]) => {
      if (target !== 'agentd' && target !== 'avatar' && target !== 'all') throw new BridgeFailure('invalid_args', 'supervisor target');
      if (!ctx.supervisor) throw new BridgeFailure('failed', i18n.t('appMain:shared.noSupportDir'));
      if (target === 'avatar' && !ctx.supervisor.restartAvatar) throw new BridgeFailure('not_implemented', 'avatar');
      if (target !== 'avatar') ctx.supervisor.restart();
      if (target !== 'agentd') ctx.supervisor.restartAvatar?.();
      return null;
    },
  };
}
