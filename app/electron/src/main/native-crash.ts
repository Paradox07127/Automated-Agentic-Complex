// Where a native process of the app crashed: the frames of the thread that crashed, each as `<module>+0x<offset>`. macOS writes a
// report of its own a moment after the exit; on Windows crash.cpp prints them before it.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, win32 } from 'node:path';
import type { Link } from '../../../../protocol/errors/fault.ts';
import { isObject, parseJson } from '../common/json.ts';
import { sleep } from '../common/sleep.ts';
import { readTail } from './ops/logs.ts';

const FRAMES = 32;
/** Seconds ReportCrash is given for its report. */
const REPORT_WAIT = 20;
const MAC_REPORTS = join(homedir(), 'Library/Logs/DiagnosticReports');

/** The crash of an .ips report (its first line is a header) of the process `pid`; null for another process or any other text. */
function macCrash(text: string, pid: number): Link | null {
  const body = parseJson(text.slice(text.indexOf('\n') + 1));
  if (!isObject(body) || body.pid !== pid || !Array.isArray(body.threads) || !Array.isArray(body.usedImages)) return null;
  const thread: unknown = body.threads[body.faultingThread as number], images = body.usedImages as { name?: string }[];
  if (!isObject(thread) || !Array.isArray(thread.frames)) return null;
  const at = (thread.frames as { imageIndex: number; imageOffset: number }[]).slice(0, FRAMES)
    .map((f) => `${images[f.imageIndex]?.name}+0x${f.imageOffset.toString(16)}`);
  return { type: String(isObject(body.exception) ? body.exception.signal : ''), at };
}

/** The crash crash.cpp printed last in `log`. */
function windowsCrash(log: string): Link | null {
  const code = [...log.matchAll(/^\S+: crash \w+ code=(0x[0-9A-F]{8}) /gm)].at(-1), stack = [...log.matchAll(/^\S+: crash stack=(.*)$/gm)].at(-1);
  return code && stack ? { type: code[1]!, at: stack[1]!.trim().split(' ').slice(0, FRAMES).map((at) => at.replace(/0x[0-9A-F]+$/, (x) => x.toLowerCase())) } : null;
}

/** The signals of Mach exceptions 1 to 6 and 10. */
const MACH: Record<number, string> = { 1: 'SIGSEGV', 2: 'SIGILL', 3: 'SIGFPE', 5: 'SIGABRT', 6: 'SIGTRAP', 10: 'SIGABRT' };
/** MINIDUMP_STREAM_TYPE. */
const MODULES = 4, EXCEPTION = 6, SYSTEM = 7, MISC = 15;

/** The process a minidump of Crashpad is of, and its crash: the one place it stopped at; null for any other bytes. Electron's own
 *  code is the module `electron`, the program itself on Windows and a framework on macOS. */
export function dumpCrash(dump: Buffer): { pid: number; link: Link } | null {
  if (dump.toString('latin1', 0, 4) !== 'MDMP') return null;
  const streams = new Map<number, number>(), directory = dump.readUInt32LE(12);
  for (let i = 0, at = directory; i < dump.readUInt32LE(8); i += 1, at += 12) streams.set(dump.readUInt32LE(at), dump.readUInt32LE(at + 8));
  const modules = streams.get(MODULES), exception = streams.get(EXCEPTION), system = streams.get(SYSTEM), misc = streams.get(MISC);
  if (modules === undefined || exception === undefined || system === undefined || misc === undefined) return null;
  const windows = dump.readUInt32LE(system + 20) === 2, code = dump.readUInt32LE(exception + 8);
  // On macOS the exception's address is the data it reached for; the pc is in the arm64 context.
  const pc = dump.readBigUInt64LE(windows ? exception + 24 : dump.readUInt32LE(exception + 164) + 264);
  const at: string[] = [];
  for (let i = 0, m = modules + 4; i < dump.readUInt32LE(modules); i += 1, m += 108) {
    const base = dump.readBigUInt64LE(m), name = dump.readUInt32LE(m + 20);
    if (pc < base || pc >= base + BigInt(dump.readUInt32LE(m + 8))) continue;
    const module = win32.basename(dump.toString('utf16le', name + 4, name + 4 + dump.readUInt32LE(name)));
    at.push(`${windows && i === 0 || module === 'Electron Framework' ? 'electron' : module}+0x${(pc - base).toString(16)}`);
  }
  return { pid: dump.readUInt32LE(misc + 8), link: { type: windows ? `0x${code.toString(16).toUpperCase().padStart(8, '0')}` : MACH[code] ?? '', at } };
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
    for (const name of names.filter((n) => n.startsWith(own) && n.endsWith('.ips')).sort().slice(-5).reverse()) {
      try {
        const found = macCrash(readFileSync(join(reports, name), 'utf8'), pid);
        if (found !== null) return found;
      } catch {
        // One that went or cannot be read: hers may be another.
      }
    }
  }
  return null;
}
