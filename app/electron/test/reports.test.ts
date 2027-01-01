import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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
  const world = { now: START, on: true as boolean | 'default' | null, status: 204, sent: [] as Report[], posting: () => {} };
  const make = () => new Reports({
    supportDir: dir, configPath: join(dir, 'config.json'), url: 'https://reports.test/v1/report', on: () => world.on, now: () => world.now, log: () => {},
    machine: async () => ({ os: 'mac 27.3', machine: { gpu: 'apple' } }), around: () => ({ reading: null, woke: false }),
    words: { files: new Set(['daemon/line.py']), types: new Set(), routes: new Set(), scripts: new Set(), errnos: new Set(), models: new Set() },
    post: async (_url, body) => {
      if (world.status === 0) throw new Error('offline');
      world.posting();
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
  world.now += 180_000;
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
  const restarted = make();
  assert.equal(restarted.view().sent.length, 1);
  world.on = false;
  world.now += 31 * DAY;
  await restarted.send();
  assert.equal(restarted.view().sent.length, 0);
  assert.doesNotMatch(readFileSync(path, 'utf8'), /daemon/);
});

test('what failed while it was off stays here when the choice cannot be written, and what went out goes out once', async (t) => {
  const { logs, world, make, fail } = setup(t), reports = make();
  reports.told();
  rmSync(join(logs, 'reports.json'));
  mkdirSync(join(logs, 'reports.json')); // no file takes the place of a directory
  world.on = false;
  reports.follow();
  world.now += 1000;
  fail(1);
  world.now += 1000;
  world.on = true;
  reports.follow();
  await reports.send();
  assert.equal(world.sent.length, 0);
  world.now += 1000;
  fail(2);
  await reports.send();
  await reports.send();
  assert.equal(world.sent.length, 1);
});

/** `path` cannot be read or written until `free`, which puts its file back. */
function block(path: string): { free(): void } {
  renameSync(path, `${path}.away`);
  mkdirSync(path);
  return { free: () => { rmSync(path, { recursive: true }); renameSync(`${path}.away`, path); } };
}

test('a choice that could not be written is written once the file takes it', async (t) => {
  const { logs, world, make, fail } = setup(t), path = join(logs, 'reports.json'), reports = make();
  reports.told();
  const blocked = block(path);
  world.on = false;
  reports.follow();
  blocked.free();
  reports.follow();
  world.now += 1000;
  fail(1);
  world.now += 1000;
  // On again while the app is not running.
  world.on = true;
  await make().send();
  assert.equal(world.sent.length, 0);
});

test('a file that cannot be read for a while is not written over, and nothing goes out meanwhile', async (t) => {
  const { logs, world, make, fail } = setup(t), path = join(logs, 'reports.json'), first = make();
  first.told();
  world.now += 1000;
  fail(1);
  await first.send();
  let blocked = block(path), reports = make();
  assert.deepEqual(reports.view(), { available: true, due: false, sent: [] });
  blocked.free();
  world.now += 1000;
  fail(2);
  await reports.send();
  assert.deepEqual([reports.view().due, reports.view().sent.length, world.sent.length], [false, 2, 2]);

  // Off for a while that the file did not hold.
  blocked = block(path);
  reports = make();
  world.on = false;
  reports.follow();
  world.now += 1000;
  fail(3);
  world.now += 1000;
  world.on = true;
  reports.follow();
  blocked.free();
  await reports.send();
  assert.deepEqual([reports.view().due, reports.view().sent.length, world.sent.length], [false, 2, 2]);
});

test('what failed while it was off stays here after a restart too, when the file took neither off nor on', async (t) => {
  for (const unread of [false, true]) {
    const { logs, world, make, fail } = setup(t);
    let reports = make();
    reports.told();
    world.now += 1000;
    const blocked = block(join(logs, 'reports.json'));
    if (unread) reports = make();
    world.on = false;
    reports.follow();
    fail(1);
    world.now += 1000;
    world.on = true;
    reports.follow();
    world.now += 1000;
    fail(2);
    world.now += 1000;
    reports.follow();
    reports = make();
    blocked.free();
    await reports.send();
    assert.deepEqual(world.sent.map((r) => r.errors[0]!.at), [['daemon/line.py:2:9']], `unread ${unread}`);
  }
});

test('repeats counted across the moment it was turned on are not told', async (t) => {
  const { world, make, fail } = setup(t), reports = make();
  reports.told();
  world.now += 1000;
  fail(1, { count: 12 });
  await reports.send();
  assert.deepEqual(world.sent.map((r) => r.count), ['1']);
});

test('a failure sent just before midnight does not go out again after it', async (t) => {
  const { world, make, fail } = setup(t), reports = make();
  reports.told();
  world.now = Date.parse('2027-01-05T23:59:00Z');
  fail(1);
  world.now += 30_000;
  await reports.send();
  world.now += 60_000;
  await reports.send();
  assert.equal(world.sent.length, 1);
  fail(1);
  world.now += 1000;
  await reports.send();
  assert.equal(world.sent.length, 2);
});

test('a report that arrives after the switch went off is still listed', async (t) => {
  const { world, make, fail } = setup(t), reports = make();
  reports.told();
  world.now += 1000;
  fail(1);
  world.posting = () => { world.on = false; reports.follow(); };
  await reports.send();
  assert.deepEqual(reports.view().sent.map((s) => s.report), world.sent);
  assert.equal(world.sent.length, 1);
});

test('clearing the logs forgets the reports, also one on its way, not that the user was told', async (t) => {
  const { world, make, fail } = setup(t), reports = make();
  reports.told();
  world.now += 1000;
  fail(1);
  await reports.send();
  world.now += 1000;
  fail(2);
  world.posting = () => reports.clear();
  await reports.send();
  assert.equal(world.sent.length, 2);
  assert.deepEqual(reports.view(), { available: true, due: false, sent: [] });
});

test('clearing the logs deletes the copy set aside too', (t) => {
  const { logs, make } = setup(t), path = join(logs, 'reports.json');
  writeFileSync(path, '{');
  const reports = make();
  assert.ok(existsSync(`${path}.unreadable`));
  reports.clear();
  assert.deepEqual([existsSync(path), existsSync(`${path}.unreadable`)], [false, false]);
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
  reports.clear();
  assert.equal(reports.view().due, true);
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
