// Runs `node --test` over the files given (default test/**/*.test.ts but e2e-headless.test.ts, which the e2e suites name)
// with the TAP reporter, prints its output, then one line `<label> <n> passed <n> failed <n> skipped`; exits 1 when one
// failed or none passed. No --test-force-exit: the forced exit drops results still on their way to stdout, with exit 0.
// Usage: node test/count.mjs <label> [file...]
import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { basename } from 'node:path';

const [label = 'ELECTRON-UNIT', ...files] = process.argv.slice(2);
const unit = () => globSync('test/**/*.test.ts').filter((f) => basename(f) !== 'e2e-headless.test.ts');
const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...(files.length > 0 ? files : unit())],
  { encoding: 'utf8', maxBuffer: 1 << 28 });
const out = `${run.stdout ?? ''}${run.stderr ?? ''}`;
process.stdout.write(out);
const count = (key) => Number(new RegExp(`^# ${key} (\\d+)\\r?$`, 'm').exec(out)?.[1] ?? 0);
const [pass, fail, skipped] = [count('pass'), count('fail'), count('skipped')];
console.log(`${label} ${pass} passed ${fail} failed ${skipped} skipped`);
// AAC_REQUIRE_PASS: a pattern of test names; at least one test must match it and every one that does must pass, not
// skip, so a host missing what some of those tests need fails instead of skipping them.
const required = process.env.AAC_REQUIRE_PASS ? new RegExp(process.env.AAC_REQUIRE_PASS) : null;
const matching = required ? out.split(/\r?\n/).filter((l) => /^(not )?ok \d+ - /.test(l) && required.test(l)) : [];
const requiredPassed = !required || (matching.length > 0 && matching.every((l) => /^ok /.test(l) && !/# SKIP/.test(l)));
if (!requiredPassed) console.log(`${label} not every test matching AAC_REQUIRE_PASS ${required} passed (${matching.length} matched)`);
// Not process.exit: on macOS it drops what a pipe has not taken yet.
process.exitCode = run.status === 0 && fail === 0 && pass > 0 && requiredPassed ? 0 : 1;
