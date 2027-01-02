// The error report: made anew, value by value, from a line of error.jsonl or agentd-error.jsonl. A value goes out only when a
// table of this build has it or it is a number in its range; none of a line's own text does. The receiver
// (tools/report-server) takes the same shape.
import errors from '../../../../protocol/errors/errors.json' with { type: 'json' };
import faults from '../../../../protocol/errors/faults.json' with { type: 'json' };
import helper from '../../../../protocol/C12-platform-helper/ops.json' with { type: 'json' };
import { NATIVE_ERRNO } from '../../../../protocol/errors/fault.ts';
import { BRIDGE_OPS } from '../../../../protocol/ui-bridge/ops.mts';
import { isObject } from './json.ts';

const REPORT_SCHEMA = 1;
export const REPORT_BYTES = 16 * 1024;

interface ReportLink { type: string; at: string[] }

export interface Report {
  schema: typeof REPORT_SCHEMA;
  /** `<version>[-<date>.<time>]+<commit>`. */
  build: string;
  /** `mac <major>.<minor>` or `windows <major>.<build>`. */
  os: string;
  component: string;
  code: string;
  cause: string;
  operation?: string;
  stage?: string;
  /** What led to the failure first. `at` of a script is `<file>:<line>:<column>`, of native code `<module>+0x<offset>`. */
  errors: ReportLink[];
  errno?: string;
  exit?: number | string;
  count: string;
  /** Of a failure that depends on the machine: of a process, of drawing, of a model. */
  machine?: Machine;
  memory?: Memory;
  engine?: Engine;
  /** How long the process had run. */
  up?: string;
  /** Within two minutes after the computer woke. */
  woke?: true;
}

/** `gpu`: maker and PCI device id; `ram`, `vram` in GiB. */
export interface Machine { cpu?: string; gpu?: string; driver?: string; ram?: number; vram?: number }

/** Just before the failure, in percent of the machine's: what was free, what the app held, and what the failed process held;
 *  `rising`: whether that had grown while it ran. */
interface Memory { free: string; app: string; held?: string; rising?: boolean; gpu_free?: string; gpu_held?: string }

/** The local model that failed: its installed component's version, the model (`custom`: a file of the user's) and what it ran on. */
interface Engine { version?: string; model?: string; device?: string }

/** What a report's Memory is made of, as shares from 0 to 1. */
export interface Reading { free: number; app: number; held?: number; rising?: boolean; gpuFree?: number; gpuHeld?: number }

/** What this build can name; `scripts`: the page's own script files. */
export interface Vocabulary { files: ReadonlySet<string>; types: ReadonlySet<string>; routes: ReadonlySet<string>; scripts: ReadonlySet<string>;
  errnos: ReadonlySet<string>; models: ReadonlySet<string> }

const COMPONENTS = new Set(['shell', 'renderer-link', 'bridge', 'page', 'agentd', 'host', 'helper', ...errors.errors.map((e) => e.component)]);
const CODES = new Set(faults.reported), CAUSES = new Set(faults.causes), KEPT = new Set(faults.not_reported), STAGES = new Set(faults.stages);
const SOURCES = ['text', 'voice', 'proactive', 'background', 'announce', 'tap', 'gift', 'game', 'glance'].map((s) => `turn ${s}`);
const ENGINES = ['breeze-server', 'gsv.cpp', 'mocap', 'motion'].map((s) => `engine ${s}`);
/** The pages (web-guard.ts) and the processes of Chromium (crash.ts). */
const PROCESSES_OF_SHELL = ['page.main', 'page.stack', ...['gpu', 'network', 'audio', 'video_capture', 'utility', 'other'].map((s) => `process.${s}`)];
// The helper's hello, cancel and shutdown have no dot, which isReport asks of an operation.
const OPERATIONS = new Set([...BRIDGE_OPS, ...Object.keys(helper.ops).filter((op) => op.includes('.')), ...Object.keys(helper.events), ...faults.parts, ...PROCESSES_OF_SHELL, ...SOURCES, ...ENGINES]);
const MODULES = new Set(['AgenticComplexMetalAvatar', 'ac-helper', 'efw.exe', 'ac-helper.exe', 'electron']);
const SHELL_SCRIPTS = new Set(['main.mjs', 'preload.cjs']);
const PYTHON = ['ArithmeticError', 'AssertionError', 'AttributeError', 'BlockingIOError', 'BrokenPipeError', 'BufferError', 'ChildProcessError',
  'ConnectionAbortedError', 'ConnectionError', 'ConnectionRefusedError', 'ConnectionResetError', 'EOFError', 'Exception', 'ExceptionGroup',
  'FileExistsError', 'FileNotFoundError', 'FloatingPointError', 'ImportError', 'IndentationError', 'IndexError', 'InterruptedError',
  'IsADirectoryError', 'KeyError', 'LookupError', 'MemoryError', 'ModuleNotFoundError', 'NameError', 'NotADirectoryError', 'NotImplementedError',
  'OSError', 'OverflowError', 'PermissionError', 'ProcessLookupError', 'RecursionError', 'RuntimeError', 'StopAsyncIteration', 'StopIteration',
  'SyntaxError', 'TimeoutError', 'TypeError', 'UnboundLocalError', 'UnicodeDecodeError', 'UnicodeEncodeError', 'ValueError', 'ZeroDivisionError',
  'json.decoder.JSONDecodeError', 'sqlite3.DatabaseError', 'sqlite3.IntegrityError', 'sqlite3.InterfaceError', 'sqlite3.OperationalError',
  'sqlite3.ProgrammingError', 'subprocess.CalledProcessError', 'subprocess.TimeoutExpired', 'socket.gaierror', 'ssl.SSLError', 'queue.Empty',
  'queue.Full', 'struct.error', 'zipfile.BadZipFile', 'urllib.error.HTTPError', 'urllib.error.URLError', 'http.client.RemoteDisconnected',
  'asyncio.exceptions.CancelledError', 'asyncio.exceptions.IncompleteReadError', 'httpx.ConnectError', 'httpx.ReadTimeout',
  'httpx.RemoteProtocolError', 'websockets.exceptions.ConnectionClosedError', 'websockets.exceptions.ConnectionClosedOK',
  'torch.OutOfMemoryError', 'torch.cuda.OutOfMemoryError', 'torch.AcceleratorError', 'numpy.linalg.LinAlgError'];
const SCRIPT = ['Error', 'ReferenceError', 'RangeError', 'URIError', 'EvalError', 'AggregateError', 'DOMException', 'BridgeFailure', 'ActionFailure',
  'ConfigError'];
/** A failure told by its code alone has the code as its type (fault.ts codeFault). */
const TYPES = new Set([...PYTHON, ...SCRIPT, ...errors.errors.map((e) => e.code)]);
/** Signals, Mach exceptions and the Windows exception codes a process dies of. */
const CRASHES = new Set(['SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGILL', 'SIGKILL', 'SIGSEGV', 'SIGTERM', 'SIGTRAP', '0x80000003', '0xC0000005', '0xC000001D',
  '0xC0000094', '0xC00000FD', '0xC0000374', '0xC0000409', '0xC000041D', '0xC0000417', '0x40000015', '0xE06D7363', '0xC0000017', '0xC000012D', '0xE0000008']);

/** SQLite's own names a record may have as its errno. */
export const SQLITE_ERRORS = ['BUSY', 'LOCKED', 'CORRUPT', 'NOTADB', 'FULL', 'IOERR', 'CANTOPEN', 'READONLY', 'CONSTRAINT', 'ERROR', 'MISUSE', 'SCHEMA', 'PERM',
  'NOMEM', 'BUSY_SNAPSHOT', 'IOERR_READ', 'IOERR_WRITE', 'IOERR_FSYNC', 'IOERR_SHORT_READ', 'CONSTRAINT_UNIQUE', 'CONSTRAINT_FOREIGNKEY',
  'CONSTRAINT_NOTNULL', 'CONSTRAINT_CHECK', 'CONSTRAINT_PRIMARYKEY'].map((s) => `SQLITE_${s}`);
const BUILD = /^\d{1,3}\.\d{1,3}\.\d{1,3}(-\d{8}\.\d{1,6})?\+[0-9a-f]{7,12}$/;
const PLACE = /^(.+):(\d{1,6}):(\d{1,7})$/, NATIVE = /^(.+)\+0x([0-9a-f]{1,9})$/;
const COUNTS = ['1', '2-9', '10-99', '100+'];
const SAME = 3;

const isBuild = (v: unknown): v is string => typeof v === 'string' && BUILD.test(v);

/** `27.3.0` of a Mac or `10.0.26100` of Windows as a report names it; null for another version. */
export function osName(system: 'mac' | 'windows', version: string): string | null {
  const m = /^(\d{1,3})\.(\d{1,3})(?:\.(\d{1,6}))?$/.exec(version);
  if (m === null) return null;
  return system === 'mac' ? `mac ${m[1]}.${m[2]}` : `windows ${m[1]}.${m[3] ?? 0}`;
}

const GPUS: Record<number, string> = { 0x106b: 'apple', 0x10de: 'nvidia', 0x1002: 'amd', 0x8086: 'intel', 0x5143: 'qualcomm' };
const DRAWS = new Set(['host', 'renderer', 'renderer-link', 'preview']);

const PROCESSES = new Set(['engine_failed', 'agentd_exit', 'agentd_unresponsive', 'helper_exit', 'shell_process_gone', 'startup_failed', 'switch_failed']);
const FREE = [5, 15, 40], HELD = [10, 25, 50], MINUTES = [1, 10, 60];
const DEVICES = new Set(['cuda', 'mps', 'gpu', 'cpu']);
const GPU = /^(apple|nvidia|amd|intel|qualcomm|other)( [0-9a-f]{4})?$/, CPU = /^(apple m\d{1,2}( (pro|max|ultra))?|(intel|amd) \d{1,3}-\d{1,3})$/;
const DRIVER = /^\d{1,3}(\.\d{1,5}){1,3}$/, VERSION = /^\d{1,4}(\.\d{1,5}){1,3}$/;

/** A graphics card by its PCI vendor and device ids. */
export function gpuName(vendor: unknown, device?: unknown): string {
  const maker = GPUS[vendor as number] ?? 'other';
  return maker !== 'other' && maker !== 'apple' && typeof device === 'number' && device > 0 && device <= 0xffff ? `${maker} ${device.toString(16).padStart(4, '0')}` : maker;
}

/** `Apple M3 Pro`, or the family and model of `Intel64 Family 6 Model 183 Stepping 1, GenuineIntel`; null for another. */
export function cpuName(text: string): string | null {
  const [, maker, family, model] = /^(Intel|AMD)64 Family (\d{1,3}) Model (\d{1,3})\b/.exec(text) ?? [];
  const name = maker !== undefined ? `${maker.toLowerCase()} ${family}-${model}` : text.toLowerCase();
  return CPU.test(name) ? name : null;
}

export const driverName = (version: unknown): string | null => typeof version === 'string' && DRIVER.test(version) ? version : null;

/** The names of the steps between `at`: `0-5`, `5-15`, `15-40`, `40+`. */
const stepsOf = (at: readonly number[]): string[] => [...at.map((to, i) => `${at[i - 1] ?? 0}-${to}`), `${at.at(-1)}+`];
const stepOf = (at: readonly number[], n: number): string => stepsOf(at)[at.filter((to) => n >= to).length]!;

const memoryOf = (r: Reading): Memory => ({ free: stepOf(FREE, r.free * 100), app: stepOf(HELD, r.app * 100),
  ...(r.held !== undefined && { held: stepOf(HELD, r.held * 100) }), ...(r.rising !== undefined && { rising: r.rising }),
  ...(r.gpuFree !== undefined && { gpu_free: stepOf(FREE, r.gpuFree * 100) }), ...(r.gpuHeld !== undefined && { gpu_held: stepOf(HELD, r.gpuHeld * 100) }) });

function engineOf(engine: unknown, v: Vocabulary): Engine | null {
  if (!isObject(engine)) return null;
  const { version, model, device } = engine;
  const out = { ...(typeof version === 'string' && VERSION.test(version) && { version }),
    ...(typeof model === 'string' && { model: v.models.has(model) ? model : 'custom' }), ...(typeof device === 'string' && DEVICES.has(device) && { device }) };
  return Object.keys(out).length > 0 ? out : null;
}

const countOf = (n: number): string => COUNTS[n < 2 ? 0 : n < 10 ? 1 : n < 100 ? 2 : 3]!;

function placeOf(at: unknown, v: Vocabulary): string {
  const text = typeof at === 'string' ? at : '';
  const [, file, line, column] = PLACE.exec(text) ?? [];
  if (file !== undefined && (v.files.has(file) || v.scripts.has(file) || SHELL_SCRIPTS.has(file))) return `${file}:${Number(line)}:${Number(column)}`;
  const [, module, offset] = NATIVE.exec(text) ?? [];
  return module !== undefined && MODULES.has(module) ? `${module}+0x${offset}` : 'outside';
}

const typeOf = (type: unknown, v: Vocabulary): string =>
  typeof type === 'string' && (TYPES.has(type) || CRASHES.has(type) || v.types.has(type)) ? type : 'other';

const OUTSIDE = new Set<unknown>(faults.outside_exits), WITH_SESSION = new Set<unknown>(faults.session_exits);
/** Node can give a Windows status as a negative number. */
const statusOf = (exit: unknown): unknown => typeof exit === 'number' && exit < -0xffff ? exit >>> 0 : exit;

/** Whether a process that ended so was ended by the system or the user, as when the session ends. */
export const endedOutside = (exit: unknown): boolean => OUTSIDE.has(statusOf(exit));

/** Whether a process that ended so tells that Windows ends the session. */
export const endedWithSession = (exit: unknown): boolean => WITH_SESSION.has(statusOf(exit));

/** Whether a process that ended so crashed, by the exception it ended with. */
export const endedByCrash = (exit: unknown): boolean =>
  CRASHES.has(typeof exit === 'number' ? `0x${(exit >>> 0).toString(16).toUpperCase().padStart(8, '0')}` : String(exit));

const exitOf = (exit: unknown): number | string | undefined =>
  typeof exit === 'number' && Number.isInteger(exit) && Math.abs(exit) <= 0xffffffff ? exit
    : typeof exit === 'string' && CRASHES.has(exit) ? exit : undefined;

/** The report of one line, seen `count` times; null when it is not one to report. `around`: how the machine was just before. */
export function reportOf(line: unknown, { os, machine }: { os: string; machine: Machine }, count: number, v: Vocabulary,
  around: { reading: Reading | null; woke: boolean } = { reading: null, woke: false }): Report | null {
  if (!isObject(line) || !isBuild(line.build) || endedOutside(line.exit)) return null;
  const { component, cause = 'unknown', req, stage, errno } = line;
  const code = typeof line.code === 'string' && line.code.startsWith('cli_exit_') ? 'cli_exit_' : line.code;
  if (typeof component !== 'string' || !COMPONENTS.has(component) || typeof code !== 'string' || !CODES.has(code)) return null;
  if (typeof cause !== 'string' || !CAUSES.has(cause) || KEPT.has(cause)) return null;
  const links = (Array.isArray(line.errors) ? line.errors : []).filter(isObject).slice(0, 4)
    .map((l) => ({ type: typeOf(l.type, v), at: (Array.isArray(l.at) ? l.at : []).slice(0, 32).map((at) => placeOf(at, v)) }));
  // An operation the app turned down, or a turn whose failure no place of the program is behind, tells nothing to mend.
  if ((code === 'unknown' || code === 'op_failed') && cause === 'unknown' && !links.some((l) => l.at.some((at) => at !== 'outside'))) return null;
  const operation = typeof req === 'string' && (OPERATIONS.has(req) || v.routes.has(req)) ? req : undefined;
  const exit = exitOf(line.exit), engine = engineOf(line.engine, v);
  const onMachine = DRAWS.has(component) || PROCESSES.has(code) || /memory|gpu/.test(cause);
  return { schema: REPORT_SCHEMA, build: line.build, os, component, code, cause, ...(operation !== undefined && { operation }),
    ...(typeof stage === 'string' && STAGES.has(stage) && { stage }), errors: links,
    ...(typeof errno === 'string' && (v.errnos.has(errno) || NATIVE_ERRNO.test(errno)) && { errno }), ...(exit !== undefined && { exit }), count: countOf(count),
    ...(onMachine && { machine, ...(around.reading !== null && { memory: memoryOf(around.reading) }), ...(engine !== null && { engine }),
      ...(typeof line.up === 'number' && { up: stepOf(MINUTES, line.up / 60) }), ...(around.woke && { woke: true as const }) }) };
}

/** What makes two reports the same failure. */
export function signatureOf(r: Report): string {
  const places = r.errors.flatMap((l) => l.at.filter((at) => at !== 'outside').slice(0, SAME)).slice(0, SAME);
  return JSON.stringify([r.build, r.component, r.code, r.cause, r.operation, r.stage, r.exit, r.errors[0]?.type, places, r.errno]);
}

const NAME = /^[\w.-]{1,80}$/, OPERATION = /^([A-Z]{3,7} \/[\w:/-]{0,110}|(turn|engine) [\w.-]{1,40}|[a-z]\w{0,40}(\.\w{1,40}){1,4})$/, AT = /^(outside|[\w./~-]{1,120}(:\d{1,6}:\d{1,7}|\+0x[0-9a-f]{1,9}))$/;
const oneOf = (at: readonly number[]) => (v: unknown) => stepsOf(at).includes(v as string);
const like = (pattern: RegExp) => (v: unknown) => typeof v === 'string' && pattern.test(v);
const size = (v: unknown) => Number.isInteger(v) && (v as number) >= 0 && (v as number) <= 4096;
/** An object with no fields but these, each absent or right. */
const only = (fields: Record<string, (v: unknown) => boolean>) => (v: unknown): boolean =>
  v === undefined || isObject(v) && Object.entries(v).every(([k, x]) => Object.hasOwn(fields, k) && fields[k]!(x));
const FIELDS: Record<keyof Report, (v: unknown) => boolean> = {
  schema: (v) => v === REPORT_SCHEMA,
  build: isBuild,
  os: (v) => typeof v === 'string' && /^(mac|windows) \d{1,3}\.\d{1,6}$/.test(v),
  component: (v) => typeof v === 'string' && NAME.test(v),
  code: (v) => typeof v === 'string' && NAME.test(v),
  cause: (v) => typeof v === 'string' && NAME.test(v),
  operation: (v) => v === undefined || typeof v === 'string' && OPERATION.test(v),
  stage: (v) => v === undefined || typeof v === 'string' && NAME.test(v),
  errors: (v) => Array.isArray(v) && v.length <= 4 && v.every((l) => isObject(l) && Object.keys(l).length === 2 && typeof l.type === 'string'
    && NAME.test(l.type) && Array.isArray(l.at) && l.at.length <= 32 && l.at.every((at) => typeof at === 'string' && AT.test(at))),
  errno: (v) => v === undefined || typeof v === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(v),
  exit: (v) => v === undefined || exitOf(v) !== undefined,
  count: (v) => COUNTS.includes(v as string),
  machine: only({ cpu: like(CPU), gpu: like(GPU), driver: like(DRIVER), ram: size, vram: size }),
  memory: only({ free: oneOf(FREE), app: oneOf(HELD), held: oneOf(HELD), rising: (v) => typeof v === 'boolean', gpu_free: oneOf(FREE), gpu_held: oneOf(HELD) }),
  engine: only({ version: like(VERSION), model: like(/^[\w-]{1,40}$/), device: (v) => DEVICES.has(v as string) }),
  up: (v) => v === undefined || oneOf(MINUTES)(v),
  woke: (v) => v === undefined || v === true,
};

/** Whether `v` has a report's fields and no other. Before each sending, and at the receiver, which knows no build's tables. */
export function isReport(v: unknown): v is Report {
  return isObject(v) && Object.keys(v).every((k) => Object.hasOwn(FIELDS, k)) && Object.entries(FIELDS).every(([k, ok]) => ok(v[k]));
}
