import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isReport, type Report } from '../src/common/report.ts';
import { REPORTING, Reports, reportsOn } from '../src/main/reports.ts';

const DAY = 86_400_000, START = Date.parse('2027-01-05T08:00:00Z');
const BUILD = '0.3.4-20270105.35425+c1bba32e90';

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'reports-')), logs = join(dir, 'logs');
  mkdirSync(logs);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const world = { now: START, on: true as boolean | 'default' | null, status: 204, sent: [] as Report[] };
  const make = () => new Reports({
    supportDir: dir, url: 'https://reports.test/v1/report', on: () => world.on, now: () => world.now, log: () => {},
    machine: async () => ({ os: 'mac 27.3', machine: { gpu: 'apple' } }), around: () => ({ reading: null, woke: false }),
    words: { files: new Set(['daemon/line.py']), types: new Set(), routes: new Set(), scripts: new Set(), errnos: new Set(), models: new Set() },
    post: async (_url, body) => {
      if (world.status === 0) throw new Error('offline');
      if (world.status < 300) world.sent.push(JSON.parse(body) as Report);
      return world.status;
    },
  });
  const fail = (line: number, more: object = {}) => writeFileSync(join(logs, 'agentd-error.jsonl'), `${JSON.stringify({ t: new Date(world.now).toISOString(),
    component: 'agentd', code: 'internal_error', message: 'jane', cause: 'internal', build: BUILD, count: 1,
    errors: [{ type: 'KeyError', at: [`daemon/line.py:${line}:9`] }], ...more })}\n`, { flag: 'a' });
  return { dir, logs, world, make, fail };
}

test('nothing is sent until the user has been told, and nothing from before', async (t) => {
  const { world, make, fail } = setup(t), reports = make();
  fail(1);
  await reports.send();
  assert.deepEqual([reports.view().due, world.sent.length], [true, 0]);
  world.now += 1000;
  reports.told();
  assert.equal(reports.view().due, false);
  await reports.send();
  assert.equal(world.sent.length, 0);
  world.now += 1000;
  fail(2);
  await reports.send();
  assert.deepEqual(world.sent.map((r) => r.errors[0]!.at), [['daemon/line.py:2:9']]);
  assert.ok(world.sent.every(isReport));
});

test('one failure goes out once a day, across restarts and a rotated file', async (t) => {
  const { logs, world, make, fail } = setup(t);
  make().told();
  world.now += 1000;
  fail(1);
  fail(1, { count: 30 });
  await make().send();
  assert.deepEqual(world.sent.map((r) => r.count), ['10-99']);
  renameSync(join(logs, 'agentd-error.jsonl'), join(logs, 'agentd-error.jsonl.1'));
  world.now += 60_000;
  fail(1);
  await make().send();
  assert.equal(world.sent.length, 1);
  world.now += DAY;
  fail(1);
  await make().send();
  assert.equal(world.sent.length, 2);
});

test('at most ten a day', async (t) => {
  const { world, make, fail } = setup(t), reports = make();
  reports.told();
  world.now += 1000;
  for (let i = 1; i <= REPORTING.perDay + 5; i += 1) fail(i);
  await reports.send();
  assert.equal(world.sent.length, REPORTING.perDay);
});

test('off sends nothing and forgets; on again begins with the next failure', async (t) => {
  const { world, make, fail } = setup(t), reports = make();
  reports.told();
  world.now += 1000;
  fail(1);
  for (const on of [false, null]) {
    world.on = on;
    reports.follow();
    await reports.send();
  }
  world.now += 1000;
  world.on = true;
  reports.follow();
  await reports.send();
  assert.equal(world.sent.length, 0);
  world.now += 1000;
  fail(2);
  await reports.send();
  assert.deepEqual(world.sent.map((r) => r.errors[0]!.at), [['daemon/line.py:2:9']]);
});

test('a receiver that cannot be reached is asked again, for a week', async (t) => {
  const { world, make, fail } = setup(t), reports = make();
  reports.told();
  world.now += 1000;
  fail(1);
  for (const status of [0, 503, 429]) {
    world.status = status;
    await reports.send();
  }
  world.status = 204;
  world.now += 6 * DAY;
  await reports.send();
  assert.equal(world.sent.length, 1);
  fail(2);
  world.status = 0;
  await reports.send();
  world.status = 204;
  world.now += 8 * DAY;
  await reports.send();
  assert.equal(world.sent.length, 1);
});

test('the user sees what went out for thirty days, and an edited list shows no foreign text', async (t) => {
  const { logs, world, make, fail } = setup(t), reports = make();
  reports.told();
  world.now += 1000;
  fail(1);
  await reports.send();
  assert.deepEqual(reports.view().sent.map((s) => s.report), world.sent);
  const path = join(logs, 'reports.json'), state = JSON.parse(readFileSync(path, 'utf8')) as { sent: object[] };
  writeFileSync(path, JSON.stringify({ ...state, sent: [...state.sent, { at: '2027-01-05', report: { note: 'jane' } }] }));
  assert.equal(reports.view().sent.length, 1);
  world.now += 31 * DAY;
  await reports.send();
  assert.equal(reports.view().sent.length, 0);
});

test('clearing the logs forgets the reports, not that the user was told', async (t) => {
  const { world, make, fail } = setup(t), reports = make();
  reports.told();
  world.now += 1000;
  fail(1);
  await reports.send();
  reports.clear();
  assert.deepEqual(reports.view(), { available: true, due: false, sent: [] });
});

test('the switch is as the file has it now; a broken file is no yes', (t) => {
  const path = join(setup(t).dir, 'config.json'), write = (text: string) => { writeFileSync(path, text); return reportsOn(path); };
  assert.deepEqual([write('{"send_error_reports": true}'), write('{'), write('{"send_error_reports": false}'), write('{}')], [true, null, false, 'default']);
});

test('one who turned it off and whose settings were reset is told again before anything goes out', async (t) => {
  const { world, make, fail } = setup(t), reports = make();
  reports.told();
  world.on = false;
  reports.follow();
  world.on = 'default';
  world.now += 1000;
  fail(1);
  await reports.send();
  assert.deepEqual([world.sent.length, reports.view().due], [0, true]);
  reports.told();
  world.now += 1000;
  fail(2);
  await reports.send();
  assert.deepEqual([world.sent.length, reports.view().due], [1, false]);
});
