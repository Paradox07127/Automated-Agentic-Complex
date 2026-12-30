// Where a native process of the app crashed: the frames of the thread that crashed, each as `<module>+0x<offset>`. macOS writes a
// report of its own a moment after the exit; on Windows crash.cpp prints them before it.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import type { Link } from '../../../../protocol/errors/fault.ts';
import { isObject, parseJson } from '../common/json.ts';
import { sleep } from '../common/sleep.ts';
import { readTail } from './ops/logs.ts';

const FRAMES = 32;
/** Seconds ReportCrash is given for its report. */
export const REPORT_WAIT = 20;
export const MAC_REPORTS = join(homedir(), 'Library/Logs/DiagnosticReports');

/** The crash of an .ips report (its first line is a header) of the process `pid`; null for another process or any other text. */
export function macCrash(text: string, pid: number): Link | null {
  const body = parseJson(text.slice(text.indexOf('\n') + 1));
  if (!isObject(body) || body.pid !== pid || !Array.isArray(body.threads) || !Array.isArray(body.usedImages)) return null;
  const thread: unknown = body.threads[body.faultingThread as number], images = body.usedImages as { name?: string }[];
  if (!isObject(thread) || !Array.isArray(thread.frames)) return null;
  const at = (thread.frames as { imageIndex: number; imageOffset: number }[]).slice(0, FRAMES)
    .map((f) => `${images[f.imageIndex]?.name}+0x${f.imageOffset.toString(16)}`);
  return { type: String(isObject(body.exception) ? body.exception.signal : ''), at };
}

/** The crash crash.cpp printed last in `log`. */
export function windowsCrash(log: string): Link | null {
  const code = [...log.matchAll(/^\S+: crash \w+ code=(0x[0-9A-F]{8}) /gm)].at(-1), stack = [...log.matchAll(/^\S+: crash stack=(.*)$/gm)].at(-1);
  return code && stack ? { type: code[1]!, at: stack[1]!.trim().split(' ').slice(0, FRAMES).map((at) => at.replace(/0x[0-9A-F]+$/, (x) => x.toLowerCase())) } : null;
}

interface Ended { pid: number; signal: string | null; log: string; from: number }

/** The crash that ended the process `pid` of `executable`, whose output is in `log` from byte `from`; null without one. */
export async function crashOf(platform: string, executable: string, { pid, signal, log, from }: Ended, reports = MAC_REPORTS): Promise<Link | null> {
  if (platform === 'windows') {
    const { size } = statSync(log);
    return windowsCrash(readTail(log, Math.min(65536, size < from ? size : size - from)).replaceAll('\r\n', '\n'));
  }
  if (signal === null) return null;
  const own = `${basename(executable)}-`;
  for (let tried = 0; tried <= REPORT_WAIT; tried += 1) {
    if (tried > 0) await sleep(1000);
    let names: string[];
    try {
      names = readdirSync(reports);
    } catch {
      return null; // a system without the folder has no reports
    }
    // Their names end in the time.
    for (const name of names.filter((n) => n.startsWith(own) && n.endsWith('.ips')).sort().slice(-5)) {
      const found = macCrash(readFileSync(join(reports, name), 'utf8'), pid);
      if (found !== null) return found;
    }
  }
  return null;
}
