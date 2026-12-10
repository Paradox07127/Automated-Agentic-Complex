// `supervisor.*`: the supervised processes' states and restarts: agentd and the avatar renderer; the states also of the
// `ssh` and `local` services and of agentd's local voice engine.
import { execFileSync } from 'node:child_process';
import { i18n } from '../../common/i18n.ts';
import { stateText } from '../../common/agentd.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { SERVICE_IDS, type ServiceId } from '../../common/config.ts';
import type { SlotState } from '../../common/runtime.ts';
import { CpuSampler } from './avatar.ts';
import type { Ops, OpsContext } from './context.ts';

/** A slot's state as text, `external` included. */
/** `restart` runs at once; `restartSoon` runs it once calls to `restartSoon` pause for `ms`. A `restart` drops a pending
 *  `restartSoon`, so a page's saves and its 立即重启后台 restart agentd once. One per app: every window's saves share it. */
export function coalescedRestart(run: () => void, ms = 2000): { restart(): void; restartSoon(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const restart = () => { clearTimeout(timer); timer = undefined; run(); };
  return { restart, restartSoon: () => { clearTimeout(timer); timer = setTimeout(restart, ms); } };
}

export function slotText(state: SlotState): string {
  return state.kind === 'external' ? 'external' : stateText(state);
}

/** protocol.ts `ProcessState`; CPU and memory are null when unread. */
export function processState(state: SlotState, pid: number | undefined,
  usage: { cpuPercent: number | null; memoryMB: number | null } = { cpuPercent: null, memoryMB: null }): Record<string, unknown> {
  const cause = state.kind === 'backoff' || state.kind === 'failed' ? state : null;
  return { state: slotText(state), pid: pid ?? null, backoff: state.kind === 'backoff' ? state.seconds : null,
    code: cause?.code ?? null, detail: cause?.detail ?? null, ...usage };
}

/** Memory as macOS's `ps -o rss=` gives it (resident KiB), in MB; null when gone or unreadable. */
export function psResidentMB(pid: number): number | null {
  let out: string;
  try {
    out = execFileSync('ps', ['-o', 'rss=', '-p', String(pid)], { encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return null;
  }
  return /^\d+$/.test(out) ? Number(out) / 1024 : null;
}

/** `voice` is agentd's gsv_server, `voiceText` its text sidecar. */
export type ProcessChild = 'agentd' | 'avatar' | ServiceId | 'voice' | 'voiceText';
/** What ProcessHistory and supervisor.state read: OpsContext's processes, CPU reader and platform. */
interface UsagePorts {
  supervisor?: Pick<NonNullable<OpsContext['supervisor']>, 'state' | 'pid' | 'avatar' | 'avatarPid'> | null;
  services?: Pick<NonNullable<OpsContext['services']>, 'view'> | null;
  voicePids?: OpsContext['voicePids'];
  cpuSeconds?: OpsContext['cpuSeconds'];
  residentMB?: OpsContext['residentMB'];
  platform?: OpsContext['platform'];
}

/** agentd, the renderer, the services that have a state and the voice engine's processes agentd names, in supervisor.state's
 *  order. */
function supervised(ctx: UsagePorts): [ProcessChild, SlotState, number | undefined][] {
  const services = SERVICE_IDS.flatMap((id): [ProcessChild, SlotState, number | undefined][] => {
    const v = ctx.services?.view(id);
    return !v || v.state === null ? [] : [[id, v.state, v.pid ?? undefined]];
  });
  const pids = ctx.voicePids?.() ?? null;
  const voice = ([['voice', pids?.server], ['voiceText', pids?.sidecar]] as const).flatMap(
    ([child, pid]): [ProcessChild, SlotState, number | undefined][] => (pid == null ? [] : [[child, { kind: 'running' }, pid]]));
  return [['agentd', ctx.supervisor?.state() ?? { kind: 'stopped' }, ctx.supervisor?.pid()],
    ['avatar', ctx.supervisor?.avatar() ?? { kind: 'stopped' }, ctx.supervisor?.avatarPid?.()], ...services, ...voice];
}

/** CPU (percent of one core since the sampler's last read) and memory of `pid`; helper first, else macOS `ps`. */
function usageOf(ctx: UsagePorts, sampler: CpuSampler, pid: number | undefined): { cpuPercent: number | null; memoryMB: number | null } {
  const share = sampler.sample(pid, pid === undefined || !ctx.cpuSeconds ? null : ctx.cpuSeconds(pid), performance.now() / 1000);
  const memoryMB = pid === undefined ? null
    : ctx.residentMB !== undefined ? (ctx.residentMB ? ctx.residentMB(pid) : null)
    : (ctx.platform ?? 'mac') !== 'mac' ? null : psResidentMB(pid);
  return { cpuPercent: share === null ? null : share * 100, memoryMB };
}

/** protocol.ts `ProcessReading`; `at` in ms since the epoch. */
export interface ProcessReading { at: number; cpuPercent: number | null; memoryMB: number | null }

/** ProcessHistory keeps up to 180 readings per process, at least 10 s apart on demand. */
export const HISTORY_EVERY_MS = 10_000;
export const HISTORY_KEEP = 180;

/** A ring of readings for each supervised process; past `keep` the oldest is overwritten. */
export class ProcessHistory {
  private lastSample = -Infinity;
  private readonly rings = new Map<ProcessChild, { items: ProcessReading[]; next: number }>();
  private readonly samplers = new Map<ProcessChild, CpuSampler>();
  private readonly ctx: UsagePorts;
  private readonly keep: number;

  constructor(ctx: UsagePorts, keep = HISTORY_KEEP) {
    this.ctx = ctx;
    this.keep = keep;
  }

  /** One reading of every supervised process; one not running reads null. */
  sample(at = Date.now()): void {
    this.lastSample = at;
    for (const [child, , pid] of supervised(this.ctx)) {
      let sampler = this.samplers.get(child);
      if (!sampler) this.samplers.set(child, sampler = new CpuSampler());
      let ring = this.rings.get(child);
      if (!ring) this.rings.set(child, ring = { items: [], next: 0 });
      const reading = { at, ...usageOf(this.ctx, sampler, pid) };
      if (ring.items.length < this.keep) ring.items.push(reading);
      else ring.items[ring.next] = reading;
      ring.next = (ring.next + 1) % this.keep;
    }
  }

  /** `child`'s readings, oldest first. */
  of(child: ProcessChild): ProcessReading[] {
    const ring = this.rings.get(child);
    return ring ? [...ring.items.slice(ring.next), ...ring.items.slice(0, ring.next)] : [];
  }

  sampleIfDue(at = Date.now()): void {
    if (at - this.lastSample >= HISTORY_EVERY_MS) this.sample(at);
  }

  /** Reads every `every` ms until the returned stop; the timer does not keep the process alive. */
  start(every = HISTORY_EVERY_MS): () => void {
    const timer = setInterval(() => this.sample(), every);
    timer.unref();
    return () => clearInterval(timer);
  }
}

/** protocol.ts `SystemUsage`: the helper's `system.usage` over the shell (its own pid, holding its page and helper
 *  processes) and each supervised process that runs, each counting the processes under it. */
export async function systemUsage(ctx: Pick<OpsContext, 'helper'> & UsagePorts, shellPid = process.pid): Promise<Record<string, unknown>> {
  if (!ctx.helper) throw new BridgeFailure('not_implemented', 'helper');
  const parts = new Map<number, string>([[shellPid, 'shell']]);
  for (const [child, , pid] of supervised(ctx)) if (pid !== undefined && !parts.has(pid)) parts.set(pid, child);
  const reply = await ctx.helper.request('system.usage', { pids: [...parts.keys()] });
  if (!reply.ok) throw new BridgeFailure('failed', reply.error.code);
  const r = reply.result as { at_ns: number; cpu_busy_ns: number; cpu_total_ns: number; memory_total_bytes: number; memory_used_bytes: number;
    gpu: { busy_percent: number | null; memory_total_bytes: number | null; memory_used_bytes: number | null } | null;
    usage: { pid: number; cpu_time_ns: number; memory_bytes: number; gpu_percent: number | null; gpu_memory_bytes: number | null }[] };
  return {
    atNs: r.at_ns, cpuBusyNs: r.cpu_busy_ns, cpuTotalNs: r.cpu_total_ns, memoryTotalBytes: r.memory_total_bytes, memoryUsedBytes: r.memory_used_bytes,
    gpu: r.gpu && { busyPercent: r.gpu.busy_percent, memoryTotalBytes: r.gpu.memory_total_bytes, memoryUsedBytes: r.gpu.memory_used_bytes },
    parts: r.usage.filter((u) => parts.has(u.pid)).map((u) => ({ id: parts.get(u.pid), cpuNs: u.cpu_time_ns, memoryBytes: u.memory_bytes,
      gpuPercent: u.gpu_percent, gpuMemoryBytes: u.gpu_memory_bytes })),
  };
}

export function supervisorOps(ctx: OpsContext): Ops {
  // One sampler per process across this surface's reads.
  const samplers = { agentd: new CpuSampler(), avatar: new CpuSampler(), tts: new CpuSampler(), tts_api: new CpuSampler(), tts_openai: new CpuSampler(),
    motion: new CpuSampler(), mocap: new CpuSampler(), llm: new CpuSampler(), voice: new CpuSampler(), voiceText: new CpuSampler() };
  return {
    'supervisor.state': () => {
      ctx.processHistory?.sampleIfDue?.();
      return Object.fromEntries(supervised(ctx).map(([child, state, pid]) =>
        [child, { ...processState(state, pid, usageOf(ctx, samplers[child], pid)), history: ctx.processHistory?.of(child) ?? [] }]));
    },
    'supervisor.usage': () => systemUsage(ctx),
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
