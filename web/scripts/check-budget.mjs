// Counts the lines of web/ and protocol/i18n by area and compares them with line-budget.json; exits 1 when an area is over.
// Areas: product code under src/ by its top folder (`src` for the files directly in it), styles, tests, demos and fakes,
// texts (protocol/i18n), scripts and config. Generated files, binaries and locks are not counted; a file's kind is the first
// rule of kindOf it meets. An area more than 5 % under its budget gets a note to lower the budget; nothing fails for it.
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Directories that are build output, caches or installs, not source. */
const SKIP = new Set(['node_modules', 'dist', 'dist-docs', 'test-results', 'playwright-report', 'coverage']);

/** Budget for an area of `count` lines: 2 % headroom. */
export const budgetFor = (count) => Math.ceil(count * 1.02);

const FIX = 'raise the budget in line-budget.json and add one line to reasons saying what was added and why it could not replace existing code';

/** The kind of a file (path from the repo root, `web/…` or `protocol/i18n/…`), or null when it is not counted. */
export function kindOf(p) {
  if (/\.(png|jpg|webp|woff2|ico|svg|mp3|wav|lock)$/.test(p) || p.endsWith('package-lock.json')) return null;
  if (p.includes('.generated.') || p.endsWith('resources.d.ts') || p.endsWith('tokens.css') || p.includes('/generated/')) return 'generated';
  if (p.startsWith('protocol/i18n/')) return 'texts';
  if (p.startsWith('web/tests/') || p.includes('.test.') || p.includes('.spec.')) return 'tests';
  if (p.endsWith('.css')) return 'styles';
  if (/\.demos?\.tsx$/.test(p) || /\/(demos|fake|mock)\//.test(p)) return 'demos and fakes';
  if (p.startsWith('web/src/') && /\.tsx?$/.test(p)) return 'product';
  if (p.startsWith('web/scripts/') || /\.(mjs|ts|json|html)$/.test(p)) return 'scripts and config';
  return null;
}

/** The budget area of a file, or null when it is not counted. */
export function areaOf(p) {
  const kind = kindOf(p);
  if (kind === 'generated' || kind == null) return null;
  if (kind !== 'product') return kind;
  const parts = p.split('/');
  return parts.length > 3 ? `src/${parts[2]}` : 'src';
}

/** Areas over budget (an area with no budget has 0) and areas more than 5 % under that a new budget would lower. */
export function judge(counts, budgets) {
  const over = [];
  const low = [];
  for (const area of [...new Set([...Object.keys(counts), ...Object.keys(budgets)])].sort()) {
    const count = counts[area] ?? 0;
    const budget = budgets[area] ?? 0;
    if (count > budget) over.push({ area, count, budget });
    else if (count < budget * 0.95 && budgetFor(count) < budget) low.push({ area, count, budget });
  }
  return { over, low };
}

/** Lines per area under the repository at `root`. */
export function count(root) {
  const counts = {};
  const walk = (rel) => {
    for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
      if (e.name.startsWith('.') || SKIP.has(e.name)) continue;
      const p = `${rel}/${e.name}`;
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const area = areaOf(p);
        if (!area) continue;
        const text = readFileSync(join(root, p));
        let n = 0;
        for (const b of text) if (b === 10) n += 1;
        counts[area] = (counts[area] ?? 0) + n;
      }
    }
  };
  walk('web');
  walk('protocol/i18n');
  return counts;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  const counts = count(fileURLToPath(new URL('../..', import.meta.url)));
  const { areas } = JSON.parse(readFileSync(new URL('./line-budget.json', import.meta.url), 'utf8'));
  const { over, low } = judge(counts, areas);
  for (const x of over) console.log(`  ${x.area}: ${x.count} lines, budget ${x.budget}\n      → ${FIX}`);
  for (const x of low) console.log(`  note: ${x.area}: ${x.count} lines, more than 5 % under its budget ${x.budget}; lower it to ${budgetFor(x.count)} in line-budget.json`);
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  console.log(`CHECK-BUDGET ${over.length} area(s) over budget, ${low.length} more than 5 % under, ${Object.keys(counts).length} area(s), ${total} lines${over.length ? ' fail' : ''}`);
  process.exit(over.length ? 1 : 0);
}
