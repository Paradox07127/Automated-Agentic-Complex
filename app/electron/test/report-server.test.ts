import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { Report } from '../src/common/report.ts';
import worker, { type Env, LIMITS } from '../../../tools/report-server/src/worker.ts';

const REPORT: Report = { schema: 1, build: '0.3.4-20270105.35425+c1bba32e90', os: 'mac 27.3', component: 'agentd', code: 'internal_error', cause: 'internal',
  errors: [{ type: 'KeyError', at: ['daemon/line.py:437:19'] }], count: '1' };

/** The Worker over its real tables in SQLite. */
function setup(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(readFileSync(new URL('../../../tools/report-server/schema.sql', import.meta.url), 'utf8'));
  const world = { allowed: true };
  type Bound = { run(): void; bind(...v: unknown[]): Bound };
  const prepare = (sql: string, values: SQLInputValue[] = []): Bound => ({ bind: (...v) => prepare(sql, v as SQLInputValue[]), run: () => { db.prepare(sql).run(...values); } });
  const env = { DB: { prepare, batch: async (all: Bound[]) => { for (const s of all) s.run(); } }, LIMIT: { limit: async () => ({ success: world.allowed }) } } as unknown as Env;
  const send = async (body: string, path = '/v1/report', method = 'POST') => (await worker.fetch(new Request(`https://reports.test${path}`,
    { method, headers: { 'CF-Connecting-IP': '203.0.113.7', 'User-Agent': 'jane' }, ...(method === 'POST' && { body }) }), env)).status;
  const rows = (sql: string) => db.prepare(sql).all().map((r) => Object.values(r));
  return { db, env, world, send, rows };
}

test('a report is counted and kept, with nothing of the request', async (t) => {
  const { send, rows } = setup(t);
  assert.deepEqual([await send(JSON.stringify(REPORT)), await send(JSON.stringify({ ...REPORT, count: '2-9' }))], [204, 204]);
  assert.deepEqual(rows('SELECT n FROM daily'), [[2]]);
  assert.deepEqual(rows('SELECT body FROM samples').map(([b]) => (JSON.parse(b as string) as Report).count), ['1', '2-9']);
  const all = JSON.stringify([rows('SELECT * FROM daily'), rows('SELECT * FROM samples')]);
  assert.ok(!all.includes('203.0.113.7') && !all.includes('jane'));
});

test('anything else is refused and leaves nothing', async (t) => {
  const { world, send, rows } = setup(t);
  assert.equal(await send(JSON.stringify({ ...REPORT, note: 'jane' })), 400);
  for (const operation of ['jane doe', '/Users/jane/Secret.txt']) assert.equal(await send(JSON.stringify({ ...REPORT, operation })), 400, operation);
  assert.equal(await send('{'), 400);
  assert.equal(await send(JSON.stringify(REPORT) + ' '.repeat(20_000)), 413);
  assert.equal(await send('', '/v1/report', 'GET'), 405);
  assert.equal(await send(JSON.stringify(REPORT), '/'), 404);
  world.allowed = false;
  assert.equal(await send(JSON.stringify(REPORT)), 429);
  assert.deepEqual(rows('SELECT * FROM daily'), []);
});

test('a flood of one failure is counted but not kept, and one of many failures stops', async (t) => {
  const { db, send, rows } = setup(t);
  for (let i = 0; i < LIMITS.samples + 5; i += 1) await send(JSON.stringify(REPORT));
  assert.deepEqual([rows('SELECT n FROM daily'), rows('SELECT count(*) FROM samples')], [[[LIMITS.samples + 5]], [[LIMITS.samples]]]);
  const today = rows('SELECT day FROM daily')[0]![0] as string, insert = db.prepare('INSERT INTO daily VALUES (?, ?, 1)');
  for (let i = 1; i < LIMITS.signaturesADay; i += 1) insert.run(today, `s${i}`);
  await send(JSON.stringify({ ...REPORT, code: 'store_damaged' }));
  await send(JSON.stringify(REPORT));
  assert.deepEqual(rows("SELECT count(*), max(n) FROM daily"), [[LIMITS.signaturesADay, LIMITS.samples + 6]]);
  assert.deepEqual(rows('SELECT count(*) FROM samples'), [[LIMITS.samples]]);
});

test('old reports are deleted', async (t) => {
  const { db, env, send, rows } = setup(t);
  await send(JSON.stringify(REPORT));
  const kept = new Date(Date.now() - LIMITS.kept * 86_400_000).toISOString().slice(0, 10);
  db.prepare('INSERT INTO daily VALUES (?, ?, 1)').run(kept, 'kept');
  const old = new Date(Date.now() - (LIMITS.kept + 1) * 86_400_000).toISOString().slice(0, 10);
  db.prepare('INSERT INTO daily VALUES (?, ?, 1)').run(old, 'old');
  db.prepare('INSERT INTO samples (day, signature, body) VALUES (?, ?, ?)').run(old, 'old', '{}');
  await worker.scheduled(null, env);
  assert.deepEqual([rows('SELECT count(*) FROM daily'), rows('SELECT count(*) FROM samples')], [[[2]], [[1]]]);
  // The day it came, those after it, the hours to the cleanup and D1's 7 days of history.
  assert.ok(1 + LIMITS.kept + 1 + 7 <= 90);
});
