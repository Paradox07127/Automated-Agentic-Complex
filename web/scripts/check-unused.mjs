// Lists files and exports nothing uses (knip, configured in scripts/knip.jsonc) that unused-baseline.json does not hold; exits 1 on any.
// The baseline holds what was unused when this check came in, one entry per file (`src/a.ts`) or export (`src/a.ts: name`);
// it only shrinks. An entry no longer found is a note; `--prune` drops such entries from the file.
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** knip issue kinds that name an unused file or export. */
const KINDS = ['files', 'exports', 'nsExports', 'types', 'nsTypes'];

const FIX = 'delete it, or use it; do not add it to the baseline';

/** Sorted baseline entries of knip's JSON report: `file` for an unused file, `file: name` for an unused export. */
export function entries(report) {
  const out = new Set();
  for (const issue of report.issues) {
    for (const kind of KINDS) {
      for (const x of issue[kind] ?? []) out.add(kind === 'files' ? x.name ?? issue.file : `${issue.file}: ${x.name}`);
    }
  }
  return [...out].sort();
}

/** Entries found but not in the baseline (`fresh`), and baseline entries no longer found (`gone`). */
export function diff(found, baseline) {
  const known = new Set(baseline);
  const now = new Set(found);
  return { fresh: found.filter((x) => !known.has(x)), gone: baseline.filter((x) => !now.has(x)) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const web = fileURLToPath(new URL('..', import.meta.url));
  const baselineAt = new URL('./unused-baseline.json', import.meta.url);
  const knip = spawnSync(
    process.execPath,
    [fileURLToPath(new URL('../node_modules/knip/bin/knip.js', import.meta.url)), '--config', 'scripts/knip.jsonc', '--no-progress', '--no-exit-code', '--reporter', 'json', '--include', KINDS.join(',')],
    { cwd: web, encoding: 'utf8', maxBuffer: 64 << 20 },
  );
  if (knip.status !== 0 || !knip.stdout.trim().startsWith('{')) {
    process.stderr.write(knip.stderr);
    console.log(`CHECK-UNUSED knip did not run (exit ${knip.status}) fail`);
    process.exit(1);
  }
  const baseline = JSON.parse(readFileSync(baselineAt, 'utf8'));
  const { fresh, gone } = diff(entries(JSON.parse(knip.stdout)), baseline);
  for (const x of fresh) console.log(`  ${x}\n      → ${FIX}`);
  const prune = process.argv.includes('--prune');
  if (gone.length && prune) {
    const left = new Set(gone);
    writeFileSync(baselineAt, `${JSON.stringify(baseline.filter((x) => !left.has(x)), null, 1)}\n`, 'utf8');
  }
  for (const x of gone) console.log(`  note: ${x} is used or gone now${prune ? '; dropped from unused-baseline.json' : '; npm run check:unused -- --prune drops it from the baseline'}`);
  console.log(`CHECK-UNUSED ${fresh.length} new unused file(s) or export(s), ${baseline.length - (prune ? gone.length : 0)} in the baseline, ${gone.length} gone from it${fresh.length ? ' fail' : ''}`);
  process.exit(fresh.length ? 1 : 0);
}
