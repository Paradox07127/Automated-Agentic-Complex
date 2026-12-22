// Usage: node test/count.mjs <label> [file...]. --test-force-exit can drop TAP results even on exit 0.
import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { basename } from 'node:path';

const [label = 'ELECTRON-UNIT', ...files] = process.argv.slice(2);
const unit = () => globSync('test/**/*.test.ts').filter((f) => basename(f) !== 'e2e-headless.test.ts');
const run = spawnSync(process.execPath, ['--test', '--test-concurrency=4', '--test-reporter=tap', ...(files.length ? files : unit())],
  { encoding: 'utf8', maxBuffer: 1 << 28, timeout: 30 * 60_000 });
const tap = run.stdout ?? '';
process.stdout.write(tap);
process.stderr.write(run.stderr ?? '');

const count = (key) => Number(new RegExp(`^# ${key} (\\d+)\\r?$`, 'm').exec(tap)?.[1]);
const pass = count('pass'), fail = count('fail'), skipped = count('skipped');
const complete = count('tests') === pass + fail + skipped && count('cancelled') === 0 && count('todo') === 0;
const results = tap.split(/\r?\n/).filter((line) => /^(not )?ok \d+ - /.test(line));
const passed = (line) => line.startsWith('ok ') && !line.includes('# SKIP');
const errors = [];
if (run.error) errors.push(run.error.code === 'ETIMEDOUT' ? 'node --test did not finish within 30 min' : `node --test failed: ${run.error.message}`);
if (!complete) errors.push('missing or incomplete TAP results');
if (process.env.AAC_ELECTRON_E2E === '1') {
  for (const scenario of ['recovery', 'approval', 'shutdown']) {
    if (!results.some((line) => line.includes(` - [${scenario}] `) && passed(line))) errors.push(`no passing ${scenario} scenario`);
  }
  if (process.platform !== 'win32' && skipped) errors.push('unexpected skipped scenario');
}
// Windows requires every real renderer scenario, including those that need an installed library.
if (process.env.AAC_REQUIRE_PASS) {
  const pattern = new RegExp(process.env.AAC_REQUIRE_PASS);
  const matching = results.filter((line) => pattern.test(line));
  if (!matching.length || !matching.every(passed)) errors.push(`missing, failed or skipped scenario matching ${pattern}`);
}
for (const error of errors) console.log(`${label} FAIL ${error}`);
console.log(`${label} ${pass} passed ${fail} failed ${skipped} skipped`);
process.exitCode = run.status === 0 && fail === 0 && pass > 0 && !errors.length ? 0 : 1;
