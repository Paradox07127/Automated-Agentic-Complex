#!/usr/bin/env node
// The error reports the receiver holds, each failure once: how often, since when, in which builds, and the source line it
// happened at. `node tools/report-server/reports.ts [--days N] [--build TEXT | --unreleased] [--local] [--json | --html FILE | <group id>]`.
// It shows the builds released on GitHub; --unreleased shows the others, which are our own.
// Reads the table through wrangler with the account's own sign-in; --local reads the one `wrangler dev` uses. A script's line comes from
// git at the build's commit, a page's or the shell's from the source maps, and native code's from the symbols that a release keeps in
// .local/symbols/<version>/<mac | windows>.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { SourceMap } from 'node:module';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { isReport, type Report } from '../../app/electron/src/common/report.ts';

const HERE = import.meta.dirname, ROOT = join(HERE, '../..');
const AROUND = 3;
const LIBRARY = /(^|\/)node_modules\/|<compiler-generated>/;
const SYMBOLIZERS = ['/opt/homebrew/opt/llvm/bin/llvm-symbolizer', '/usr/local/opt/llvm/bin/llvm-symbolizer'];

/** A place with its source: `lines` from `first` on, the failing one at `line`. */
interface Place { at: string; file?: string; line?: number; column?: number; in?: string; first?: number; lines?: string[]; onMain?: boolean }
interface Group {
  id: string; title: string; reports: number; since: string; last: string; builds: string[]; systems: string[]; causes: string[];
  /** Of its samples, how many tell each: how the memory was, what it ran on, and which model. */
  memory: Counts; machines: Counts; engines: Counts; ran: Counts;
  errors: { type: string; places: Place[] }[]; sample: Report;
}
type Counts = Record<string, number>;
/** A day of a signature with one of its samples; `id`: the sample's. */
export interface Row { day: string; signature: string; n: number; id?: number; body: string }

const once = <A extends string, T>(make: (key: A) => T) => {
  const made = new Map<A, T>();
  return (key: A): T => {
    if (!made.has(key)) made.set(key, make(key));
    return made.get(key)!;
  };
};
const run = (command: string, args: string[]): string | null => {
  try {
    return execFileSync(command, args, { encoding: 'utf8', maxBuffer: 64 << 20, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
};
const source = once((spec: string) => run('git', ['-C', ROOT, 'show', spec])?.split('\n') ?? null);
const mapOf = once((path: string) => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as ConstructorParameters<typeof SourceMap>[0] & { sourcesContent?: string[] } : null);
const mapped = once((path: string) => { const map = mapOf(path); return map && new SourceMap(map); });

/** The lines around `line`, and whether main still has that line in `file`. */
function shown(at: string, file: string, line: number, column: number | undefined, text: string[] | null, inside?: string): Place {
  if (text === null || text[line - 1] === undefined) return { at, file, line, column, in: inside };
  const first = Math.max(1, line - AROUND), failing = text[line - 1]!.trim();
  return { at, file, line, column, in: inside, first, lines: text.slice(first - 1, line + AROUND),
    onMain: source(`main:${file}`)?.some((l) => l.trim() === failing) ?? false };
}

/** The `def` or `class` chain a Python line is in. */
function scope(text: string[], line: number): string | undefined {
  const names: string[] = [];
  let depth = Infinity;
  for (let i = line - 1; i >= 0 && depth > 0; i -= 1) {
    const m = /^(\s*)(?:async )?(?:def|class) (\w+)/.exec(text[i]!), indent = /^\s*/.exec(text[i]!)![0].length;
    if (i === line - 1 && !m) depth = indent;
    else if (m && m[1]!.length < depth) {
      names.unshift(m[2]!);
      depth = m[1]!.length;
    }
  }
  return names.join('.') || undefined;
}

function native(at: string, module: string, offset: number, symbols: string): Place {
  if (module.endsWith('.exe')) {
    const tool = SYMBOLIZERS.find(existsSync);
    const out = tool && existsSync(join(symbols, module)) ? run(tool, [`--obj=${join(symbols, module)}`, '--relative-address', '--no-inlines', `0x${offset.toString(16)}`]) : null;
    const [name, where] = out?.split('\n') ?? [], m = /^(.*):(\d+):(\d+)$/.exec(where ?? '');
    return m && m[1] !== '??' ? inTree(at, m[1]!.replaceAll('\\', '/'), Number(m[2]), name) : { at };
  }
  const dwarf = join(symbols, `${module}.dSYM/Contents/Resources/DWARF`), file = existsSync(dwarf) ? run('ls', [dwarf])!.trim() : '';
  const out = file && run('atos', ['-fullPath', '-o', join(dwarf, file), '-l', '0x100000000', `0x${(0x100000000 + offset).toString(16)}`]);
  const m = /^(.*?) \(in [^)]*\) \((.*):(\d+)\)$/.exec((out ?? '').trim());
  return m ? inTree(at, m[2]!, Number(m[3]), m[1]) : { at };
}

/** What a report says of the memory, which decides whose failure it is. */
export function memoryOf({ cause, exit, memory: m }: Report): string {
  if (cause === 'gpu_out_of_memory' || cause === 'out_of_memory' || exit === '0xC0000017' || exit === '0xC000012D' || exit === '0xE0000008') return 'ran out, as the program itself says';
  if (m === undefined) return 'not known';
  if (m.free !== '0-5' && m.gpu_free !== '0-5') return 'had room: a fault of the program';
  if (m.rising) return 'full, and the failed part kept growing: likely our leak';
  const held = m.free === '0-5' ? m.held : m.gpu_held;
  if (held === undefined) return 'full';
  return held === '0-10' ? 'full of other programs' : 'full with what the failed part had loaded: too large for this machine';
}

const pci = once((path: string) => {
  const names = new Map<string, string>();
  let vendor = '';
  for (const line of existsSync(path) ? readFileSync(path, 'utf8').split('\n') : []) {
    const m = /^(\t?)([0-9a-f]{4}) {2}(.+)$/.exec(line);
    if (m && m[1] === '') vendor = m[2]!;
    else if (m) names.set(`${vendor} ${m[2]}`, m[3]!);
  }
  return names;
});
const VENDORS: Record<string, string> = { nvidia: '10de', amd: '1002', intel: '8086', qualcomm: '5143' };

function machineText({ machine: m, os }: Report): string | null {
  if (m === undefined) return null;
  const [maker, device] = (m.gpu ?? '').split(' '), name = device && pci(join(ROOT, '.local/cache/pci.ids')).get(`${VENDORS[maker!]} ${device}`);
  // NVIDIA's own number is the last five digits of Windows' one: 32.0.15.6094 is 560.94.
  const digits = m.driver?.replaceAll('.', '').slice(-5), driver = maker === 'nvidia' && digits ? `${Number(digits.slice(0, 3))}.${digits.slice(3)}` : m.driver;
  return [os, m.cpu, m.ram !== undefined && `${m.ram} GB`, m.cpu?.startsWith('apple') ? '' : name ? `${maker} ${name}` : m.gpu, m.vram !== undefined && `${m.vram} GB card`, driver && `driver ${driver}`]
    .filter(Boolean).join(', ');
}

const engineText = ({ engine: e, operation }: Report): string | null => e ? [operation?.replace('engine ', ''), e.version, e.model, e.device].filter(Boolean).join(' ') : null;
const ranText = ({ up, woke }: Report): string | null => up === undefined && !woke ? null : [up && `${up} min`, woke && 'just after the computer woke'].filter(Boolean).join(', ');

const add = (counts: Counts, more: Counts): Counts => {
  const out = { ...counts };
  for (const [k, n] of Object.entries(more)) out[k] = (out[k] ?? 0) + n;
  return out;
};
const count = (texts: (string | null)[]): Counts => texts.reduce<Counts>((c, x) => x === null ? c : add(c, { [x]: 1 }), {});
const told = (counts: Counts): string => Object.entries(counts).sort((a, b) => b[1] - a[1]).map(([x, n]) => `${n} × ${x}`).join('; ');

let commit = '';
/** A build machine's path as the repository's own. */
function inTree(at: string, path: string, line: number, inside?: string): Place {
  const file = /\/((?:private\/renderer|app\/helpers)\/.*)$/.exec(path)?.[1];
  return file ? shown(at, file, line, undefined, source(`${commit}:${file}`), inside) : { at, file: path, line, in: inside };
}

function resolve(at: string, report: Report, above: boolean, symbolsRoot: string): Place {
  const [version, sha] = report.build.split('+') as [string, string];
  const symbols = join(symbolsRoot, version, report.os.split(' ')[0]!);
  commit = sha;
  const code = /^(.+)\+0x([0-9a-f]+)$/.exec(at);
  // Above the innermost frame an address is where its call returns to: the call is before it.
  if (code) return native(at, code[1]!, parseInt(code[2]!, 16) - (above ? 1 : 0), symbols);
  const m = /^(.+):(\d+):(\d+)$/.exec(at);
  if (!m) return { at };
  const [, name, line, column] = m as unknown as [string, string, string, string];
  if (name.endsWith('.py')) {
    const file = name.startsWith('services/') ? name.slice('services/'.length) : `agent/agentd/${name}`, text = source(`${sha}:${file}`);
    return shown(at, file, Number(line), Number(column) || undefined, text, text ? scope(text, Number(line)) : undefined);
  }
  const path = join(symbols, `${name}.map`), entry = mapped(path)?.findEntry(Number(line) - 1, Number(column) - 1);
  if (!entry || !('originalSource' in entry)) return { at };
  const map = mapOf(path)!, i = map.sources.indexOf(entry.originalSource);
  const root = entry.originalSource;
  if (LIBRARY.test(root)) return { at, file: root, line: entry.originalLine + 1, column: entry.originalColumn + 1 };
  return shown(at, root, entry.originalLine + 1, entry.originalColumn + 1, map.sourcesContent?.[i]?.split('\n') ?? null);
}

/** One group for each failure, the same line in several builds being one; the most reported first. `build`: only of builds
 *  whose name has it. */
export function groups(rows: Row[], symbolsRoot = join(ROOT, '.local/symbols'), build = ''): Group[] {
  const found = new Map<string, Group>(), bySignature = new Map<string, { report: Report; samples: Map<string, Report>; days: Map<string, number>; systems: Set<string> }>();
  for (const { day, signature, n, id, body } of rows) {
    const report: unknown = JSON.parse(body);
    if (!isReport(report) || !report.build.includes(build)) continue;
    const s = bySignature.get(signature) ?? { report, samples: new Map(), days: new Map(), systems: new Set() };
    s.days.set(day, n);
    s.samples.set(String(id ?? body), report);
    s.systems.add(report.os);
    bySignature.set(signature, s);
  }
  for (const { report, samples, days, systems } of bySignature.values()) {
    const reports = [...samples.values()], hard = reports.filter((r) => r.machine !== undefined);
    const tells = { memory: count(hard.map(memoryOf)), machines: count(reports.map(machineText)), engines: count(reports.map(engineText)), ran: count(reports.map(ranText)) };
    const errors = report.errors.map((e) => ({ type: e.type, places: e.at.filter((at) => at !== 'outside').map((at) => resolve(at, report, at !== e.at[0], symbolsRoot)) }));
    const all = errors.flatMap((e) => e.places), named = all.filter((p) => p.file !== undefined), own = named.filter((p) => !LIBRARY.test(p.file!)), top = [own, named, all].find((ps) => ps.length > 0)?.slice(0, 3) ?? [];
    const line = (p: Place) => p.lines ? `${p.file} ${p.lines[p.line! - p.first!]!.trim()}` : p.file ? `${p.file}:${p.line}` : `${p.at} ${report.build}`;
    const key = JSON.stringify([report.component, report.code, report.stage, report.operation, errors[0]?.type, top.length > 0 ? top.map(line) : report.exit]);
    const id = createHash('sha256').update(key).digest('hex').slice(0, 6), dates = [...days.keys()].sort(), n = [...days.values()].reduce((a, b) => a + b, 0);
    const where = top[0]?.file ? `${top[0].file}:${top[0].line}${top[0].in ? ` ${top[0].in}` : ''}` : top[0]?.at ?? report.operation ?? '';
    const g = found.get(id), more = (a: string[], b: Iterable<string>) => [...new Set([...a, ...b])].sort();
    for (const k of ['memory', 'machines', 'engines', 'ran'] as const) tells[k] = add(g?.[k] ?? {}, tells[k]);
    // The newest build's lines are the ones to read.
    if (!g || dates.at(-1)! >= g.last) {
      found.set(id, { id, title: [report.component, report.code, errors[0]?.type, where].filter(Boolean).join(' · '), reports: (g?.reports ?? 0) + n,
        since: [g?.since ?? dates[0]!, dates[0]!].sort()[0]!, last: dates.at(-1)!, builds: more(g?.builds ?? [], [report.build]), systems: more(g?.systems ?? [], systems),
        causes: more(g?.causes ?? [], [report.cause]), ...tells, errors, sample: report });
    } else {
      Object.assign(g, { reports: g.reports + n, since: [g.since, dates[0]!].sort()[0], builds: more(g.builds, [report.build]), systems: more(g.systems, systems), causes: more(g.causes, [report.cause]), ...tells });
    }
  }
  return [...found.values()].sort((a, b) => b.reports - a.reports);
}

const place = (p: Place): string => `${p.file ? `${p.file}:${p.line}${p.column ? `:${p.column}` : ''}${p.in ? ` (${p.in})` : ''}${p.lines ? p.onMain ? '' : '  [not on main any more]' : ''}` : p.at}`;
const code = (p: Place): string => (p.lines ?? []).map((l, i) => {
  const n = p.first! + i, failing = n === p.line;
  return `  ${failing ? '>' : ' '} ${String(n).padStart(5)} ${l}${failing && p.column ? `\n${' '.repeat(10 + p.column)}^` : ''}`;
}).join('\n');

export function detail(g: Group): string {
  const { sample } = g;
  return [`${g.id}  ${g.title}`, `${g.reports} reports, ${g.since} to ${g.last}`, `cause: ${g.causes.join(', ')}${sample.stage ? `; stage: ${sample.stage}` : ''}${sample.operation ? `; operation: ${sample.operation}` : ''}`
    + `${sample.errno ? `; errno: ${sample.errno}` : ''}${sample.exit !== undefined ? `; exit: ${sample.exit}` : ''}`, `builds: ${g.builds.join(', ')}`, `systems: ${g.systems.join(', ')}`,
  ...(['memory', 'machines', 'engines', 'ran'] as const).flatMap((k) => Object.keys(g[k]).length > 0 ? [`${k}: ${told(g[k])}`] : []),
  ...g.errors.flatMap((e, i) => ['', `${i === 0 ? 'origin' : 'then'}: ${e.type}`, ...e.places.flatMap((p) => [place(p), ...(p.lines ? [code(p)] : [])])])].join('\n');
}

const escape = (s: string) => s.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
export const page = (all: Group[], days: number): string => `<!doctype html><html lang="en"><meta charset="utf-8"><title>Error reports</title>
<style>body{font:14px/1.5 system-ui;margin:24px auto;max-width:1100px;padding:0 16px;color:#1d1d1f;background:#fff}summary{cursor:pointer;padding:8px 0;display:flex;gap:16px}
summary b{min-width:64px;text-align:right}details{border-top:1px solid #ddd}pre{overflow:auto;background:#f5f5f7;padding:12px;font-size:12px}
@media(prefers-color-scheme:dark){body{color:#eee;background:#1c1c1e}pre{background:#2c2c2e}details{border-color:#444}}</style>
<h1>Error reports</h1><p>${all.length} failures, ${all.reduce((n, g) => n + g.reports, 0)} reports in ${days} days</p>
${all.map((g) => `<details><summary><b>${g.reports}</b><span>${escape(g.title)}</span></summary><pre>${escape(detail(g))}</pre></details>`).join('\n')}</html>\n`;

function read(days: number, local: boolean): Row[] {
  const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
  const sql = `SELECT d.day, d.signature, d.n, s.id, s.body FROM daily d JOIN samples s ON s.day = d.day AND s.signature = d.signature WHERE d.day >= '${since}' ORDER BY d.day`;
  const out = execFileSync(join(HERE, 'node_modules/.bin/wrangler'), ['d1', 'execute', 'reports', local ? '--local' : '--remote', '--json', '--command', sql],
    { cwd: HERE, encoding: 'utf8', maxBuffer: 256 << 20, stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } });
  return (JSON.parse(out) as { results: Row[] }[])[0]!.results;
}

/** Keeps the rows whose build has a release among `tags`, or with `yes` false those whose build has none. */
export const ofReleases = (tags: ReadonlySet<string>, yes: boolean) => ({ body }: Row): boolean => tags.has(`v${(JSON.parse(body) as Report).build.split('+')[0]}`) === yes;

async function releases(): Promise<Set<string>> {
  const { urls } = JSON.parse(readFileSync(join(ROOT, 'protocol/ids.json'), 'utf8')) as { urls: { update_repo: string } };
  const answer = await fetch(`${urls.update_repo.replace('github.com/', 'api.github.com/repos/')}/releases?per_page=100`);
  if (!answer.ok) throw new Error(`GitHub did not list the releases: ${answer.status}`);
  return new Set((await answer.json() as { tag_name: string }[]).map((r) => r.tag_name));
}

if (import.meta.main) {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { days: { type: 'string', default: '30' }, build: { type: 'string', default: '' },
    local: { type: 'boolean', default: false }, unreleased: { type: 'boolean', default: false }, json: { type: 'boolean', default: false }, html: { type: 'string' } } });
  const days = Number(values.days), rows = read(days, values.local), tags = values.local || values.build ? null : await releases();
  const all = groups(tags ? rows.filter(ofReleases(tags, !values.unreleased)) : rows, undefined, values.build);
  const rest = tags && !values.unreleased ? groups(rows.filter(ofReleases(tags, false))).reduce((n, g) => n + g.reports, 0) : 0;
  if (rest > 0) console.error(`left out: ${rest} reports of builds never released (--unreleased shows them)`);
  if (values.html) writeFileSync(values.html, page(all, days));
  else if (values.json) console.log(JSON.stringify(all, null, 2));
  else if (positionals[0]) console.log(all.filter((g) => g.id === positionals[0]).map(detail).join('\n\n') || `no group ${positionals[0]}`);
  else console.log(all.map((g) => `${g.id} ${String(g.reports).padStart(6)}  ${g.since}…${g.last}  ${g.title}`).join('\n') || `no reports in ${days} days`);
}
