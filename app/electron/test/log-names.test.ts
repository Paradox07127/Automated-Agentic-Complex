// The log file names are src/common/log-line.ts's (LOG_SOURCES, ERROR_FILES); other files get a path from log.ts logPath.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';

const SRC = new URL('../src/', import.meta.url);
const TABLE = 'common/log-line.ts';
/** A migration run's own output next to the support dir's config, not one of `<support>/logs`. */
const OTHER = new Set(['seed-migration.log']);
const NAME = /(['"])(\w[\w.-]*\.(?:log|jsonl)(?:\.\d+)?)\1/g;

test('the name pattern finds a quoted log file name and passes a bare suffix', () => {
  assert.deepEqual([..."join(logs, 'agentd.log'), \"ui.log.1\", 'error.jsonl'".matchAll(NAME)].map((m) => m[2]),
    ['agentd.log', 'ui.log.1', 'error.jsonl']);
  assert.deepEqual([..."name.endsWith('.log') || name.endsWith('error.jsonl ')".matchAll(NAME)], []);
});

test('no file under src outside common/log-line.ts spells a log file name', () => {
  const found = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
    .filter((f) => f.endsWith('.ts') && f.split('\\').join('/') !== TABLE)
    .flatMap((f) => [...readFileSync(new URL(f, SRC), 'utf8').matchAll(NAME)].map((m) => m[2]!).filter((n) => !OTHER.has(n))
      .map((n) => `src/${f}: ${n}`));
  assert.deepEqual(found, []);
});
