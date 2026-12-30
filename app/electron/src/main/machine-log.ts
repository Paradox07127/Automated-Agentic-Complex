// How full the memory was, and what each process of the app held, just before one of them failed: afterwards its memory is
// free again and tells nothing. A reading is taken every 10 s while the character is on screen; at quit they are kept in
// logs/memory.json for the failures not yet reported.
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isObject, parseJson } from '../common/json.ts';
import type { HelperResults } from '../common/ops.generated.ts';
import { cpuName, driverName, gpuName, type Machine, type Reading } from '../common/report.ts';
import { writeAtomic } from './files.ts';

export const MEMORY = { everyMs: 10_000, keptMs: 70 * 60_000, staleMs: 60_000, risingMs: 5 * 60_000, settledMs: 60_000, wokeMs: 120_000 } as const;
const GIB = 2 ** 30;

/** Shares of the machine's memory, 0 to 1; `gpu`: of a graphics card with memory of its own. */
interface Sample { at: number; free: number; gpuFree?: number; held: Record<string, [memory: number, gpu?: number]> }

export interface MachineLogOptions {
  supportDir: string;
  /** Whether readings are to be taken now. */
  active(): boolean;
  /** `system.usage` of the shell and everything under it; null when the helper has no answer. */
  read(): Promise<HelperResults['system.usage'] | null>;
  now?: () => number;
}

const share = (part: number, whole: number) => Math.round(Math.min(1, Math.max(0, part / whole)) * 1000) / 1000;

export class MachineLog {
  private readonly o: MachineLogOptions;
  private readonly now: () => number;
  private readonly path: string;
  private samples: Sample[];
  private resumed: number[] = [];

  constructor(options: MachineLogOptions) {
    this.o = options;
    this.now = options.now ?? Date.now;
    this.path = join(options.supportDir, 'logs', 'memory.json');
    const kept = existsSync(this.path) ? parseJson(readFileSync(this.path, 'utf8')) : null;
    this.samples = isObject(kept) && Array.isArray(kept.samples) ? kept.samples as Sample[] : [];
  }

  async sample(): Promise<void> {
    if (!this.o.active()) return;
    const r = await this.o.read();
    if (r === null) return;
    const at = this.now(), card = r.gpu?.memory_total_bytes ? r.gpu : null;
    this.samples = this.samples.filter((s) => at - s.at < MEMORY.keptMs);
    this.samples.push({ at, free: share(r.memory_total_bytes - r.memory_used_bytes, r.memory_total_bytes),
      ...(card?.memory_used_bytes != null && { gpuFree: share(card.memory_total_bytes! - card.memory_used_bytes, card.memory_total_bytes!) }),
      held: Object.fromEntries(r.usage.map((u) => [u.pid, [share(u.memory_bytes, r.memory_total_bytes),
        ...(card !== null && u.gpu_memory_bytes !== null ? [share(u.gpu_memory_bytes, card.memory_total_bytes!)] : [])] as Sample['held'][string]])) });
  }

  /** The computer woke from sleep. */
  woke(): void {
    this.resumed = [...this.resumed.slice(-9), this.now()];
  }

  /** The state just before the failure of a line of the error records. */
  around(line: Record<string, unknown>): { reading: Reading | null; woke: boolean } {
    const at = Date.parse(String(line.t)), pid = typeof line.pid === 'number' ? String(line.pid) : null;
    const woke = this.resumed.some((r) => at >= r && at - r < MEMORY.wokeMs);
    const before = this.samples.filter((s) => s.at <= at && (pid === null || s.held[pid] !== undefined)), last = before.at(-1);
    if (last === undefined || at - last.at > MEMORY.staleMs) return { reading: null, woke };
    const own = pid === null ? undefined : last.held[pid]!;
    // From a minute after it appeared, when what it loads at its start is in.
    const settled = own && before.find((s) => s.at - before[0]!.at >= MEMORY.settledMs);
    return { woke, reading: { free: last.free, app: Math.min(1, Object.values(last.held).reduce((n, [memory]) => n + memory, 0)),
      ...(last.gpuFree !== undefined && { gpuFree: last.gpuFree }),
      ...(own && { held: own[0], ...(own[1] !== undefined && { gpuHeld: own[1] }) }),
      ...(own && settled && last.at - settled.at >= MEMORY.risingMs && {
        rising: [0, 1].some((i) => (own[i] ?? 0) > 1.3 * (settled.held[pid!]![i] ?? 1) && own[i]! - settled.held[pid!]![i]! >= 0.02) }) } };
  }

  /** At quit. */
  save(): void {
    if (this.samples.length > 0) writeAtomic(this.path, `${JSON.stringify({ samples: this.samples })}\n`, 0o600);
  }

  /** The user cleared the logs. */
  clear(): void {
    this.samples = [];
    rmSync(this.path, { force: true });
  }
}

const gib = (bytes: number) => bytes / GIB;

/** The parts of the machine a report may name. `cpu`: `Apple M3 Pro`, or Windows' PROCESSOR_IDENTIFIER; `gpus`: gpuDevice of
 *  Electron's complete GPU info. */
export function machineOf({ cpu, memory, gpus, cardMemory }: { cpu: string; memory: number; gpus: unknown; cardMemory: number | null }): Machine {
  const devices = (Array.isArray(gpus) ? gpus : []).filter(isObject), d = devices.find((x) => x.active === true) ?? devices[0];
  // A Mac's driver is its system.
  const gpu = d && gpuName(d.vendorId, d.deviceId), driver = gpu === 'apple' ? null : driverName(d?.driverVersion), chip = cpuName(cpu);
  return { ...(chip !== null && { cpu: chip }), ...(gpu !== undefined && { gpu }), ...(driver !== null && { driver }),
    ram: Math.round(gib(memory)), ...(cardMemory !== null && { vram: Math.round(gib(cardMemory)) }) };
}
