// Lists code copied within src/ (jscpd over .ts, .tsx and .css) that dup-baseline.json does not hold; exits 1 on any.
// Tests, generated files, demo and mock data and the locale tables are left out. A clone counts from MIN_TOKENS tokens over
// MIN_LINES lines, comments not counted: below that, CSS rules that set the same few properties in the same order match by chance.
// A clone is keyed by its two files and a hash of its text without comments and blanks, so moving it within a file keeps it
// known. The baseline holds the clones found when this check came in and only shrinks; `--prune` drops clones no longer found
// and writes the new key of a moved one (see diff).
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runJscpd } from 'jscpd';

const MIN_TOKENS = 70;
const MIN_LINES = 6;

/** Left out of the scan, relative to the web root. */
const IGNORE = [
  '**/*.generated.ts',
  'src/design/tokens.css',
  'src/mock/**',
  'src/bridge/fake/**',
  'src/locales/**',
  'src/i18n/**',
  'src/i18n.ts',
  '**/*.test.*',
];

const FIX = 'keep one copy: move it to the nearest shared module';

/** A fragment's text without comments and white space. */
export function normalize(text) {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('')
    .replace(/\s+/g, '');
}

/** The baseline key of a clone between fragments `a` and `b` ({ file, text }); the same whichever is first. */
export function cloneKey(a, b) {
  const [first, second] = [a.file, b.file].sort();
  const text = [normalize(a.text), normalize(b.text)].sort()[0];
  return `${first} ${second} ${createHash('sha256').update(text).digest('hex').slice(0, 16)}`;
}

/**
 * Keys found but not in the baseline (`fresh`), and baseline keys no longer found (`gone`); a key may stand several times.
 * A new key with the hash of a gone one (a renamed file), else with its two files (an edit to the clone), is the gone
 * clone `moved`, not a new one.
 */
export function diff(found, baseline) {
  const left = new Map();
  for (const k of baseline) left.set(k, (left.get(k) ?? 0) + 1);
  let fresh = [];
  for (const k of found) {
    if (left.get(k)) left.set(k, left.get(k) - 1);
    else fresh.push(k);
  }
  let gone = [...left].flatMap(([k, n]) => Array(n).fill(k));
  const moved = [];
  const hash = (k) => k.slice(k.lastIndexOf(' ') + 1);
  const files = (k) => k.slice(0, k.lastIndexOf(' '));
  for (const same of [hash, files]) {
    fresh = fresh.filter((to) => {
      const i = gone.findIndex((from) => same(from) === same(to));
      if (i < 0) return true;
      moved.push({ from: gone[i], to });
      gone = gone.filter((_, j) => j !== i);
      return false;
    });
  }
  return { fresh, moved, gone };
}

/** jscpd's clones under `web`/src in files of `format`; null when jscpd fails, after printing why. */
function jscpd(web, format, extra) {
  const out = mkdtempSync(join(tmpdir(), 'check-dup-'));
  try {
    const run = runJscpd(
      ['src', '--format', format, ...extra, '--mode', 'weak', '--min-tokens', String(MIN_TOKENS), '--min-lines', String(MIN_LINES), '--ignore', IGNORE.join(','), '--absolute', '--reporters', 'json,silent', '--output', out],
      { cwd: web, encoding: 'utf8' },
    );
    if (run.error || run.status !== 0) {
      process.stderr.write(run.stderr ?? String(run.error));
      return null;
    }
    return JSON.parse(readFileSync(join(out, 'jscpd-report.json'), 'utf8')).duplicates;
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

/** The clones under `web`/src: { a, b: { file, start, end, text }, lines, key }; null when jscpd fails, after printing why. */
export function scan(web) {
  // Code also matches with names renamed one to one; in CSS that would match any rules with the same properties.
  const code = jscpd(web, 'typescript,tsx', ['--ignore-identifiers=consistent']);
  const css = code && jscpd(web, 'css', []);
  if (!css) return null;
  const lines = new Map();
  const fragment = (f) => {
    // jscpd names a Windows file with a `\\?\` before the drive.
    const file = relative(web, f.name.replace(/^\\\\\?\\/, '')).split('\\').join('/');
    if (!lines.has(file)) lines.set(file, readFileSync(join(web, file), 'utf8').split('\n'));
    return { file, start: f.start, end: f.end, text: lines.get(file).slice(f.start - 1, f.end).join('\n') };
  };
  return [...code, ...css].map((d) => {
    const a = fragment(d.firstFile);
    const b = fragment(d.secondFile);
    return { a, b, lines: d.lines, key: cloneKey(a, b) };
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const baselineAt = new URL('./dup-baseline.json', import.meta.url);
  const clones = scan(fileURLToPath(new URL('..', import.meta.url)));
  if (!clones) {
    console.log('CHECK-DUP jscpd did not run fail');
    process.exit(1);
  }
  const baseline = JSON.parse(readFileSync(baselineAt, 'utf8'));
  const { fresh, moved, gone } = diff(clones.map((c) => c.key), baseline);
  const unseen = new Map();
  for (const k of fresh) unseen.set(k, (unseen.get(k) ?? 0) + 1);
  for (const c of clones) {
    if (!unseen.get(c.key)) continue;
    unseen.set(c.key, unseen.get(c.key) - 1);
    console.log(`  ${c.a.file}:${c.a.start}-${c.a.end}\n  ${c.b.file}:${c.b.start}-${c.b.end}  (${c.lines} lines)\n      → ${FIX}`);
  }
  const prune = process.argv.includes('--prune');
  if ((gone.length || moved.length) && prune) {
    const kept = [...baseline];
    for (const k of [...gone, ...moved.map((m) => m.from)]) kept.splice(kept.indexOf(k), 1);
    writeFileSync(baselineAt, `${JSON.stringify([...kept, ...moved.map((m) => m.to)].sort(), null, 1)}\n`, 'utf8');
  }
  for (const m of moved) console.log(`  note: clone ${m.from} is now ${m.to}${prune ? '; replaced in dup-baseline.json' : '; npm run check:dup -- --prune records it in the baseline'}`);
  for (const k of gone) console.log(`  note: clone ${k} is gone${prune ? '; dropped from dup-baseline.json' : '; npm run check:dup -- --prune drops it from the baseline'}`);
  console.log(`CHECK-DUP ${fresh.length} new clone(s), ${baseline.length - (prune ? gone.length : 0)} in the baseline, ${gone.length} gone from it${fresh.length ? ' fail' : ''}`);
  process.exit(fresh.length ? 1 : 0);
}
