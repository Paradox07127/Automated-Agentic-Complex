import assert from 'node:assert/strict';
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isReport, reportOf } from '../src/common/report.ts';
import { ChildFaults } from '../src/main/child-faults.ts';
import { flushLogs } from '../src/main/log.ts';

const WORDS = { files: new Set<string>(), types: new Set<string>(), routes: new Set<string>(), scripts: new Set<string>(), errnos: new Set<string>(), models: new Set<string>() };

test('what the renderer and the helper went on after is recorded once, with its time and count, and reported without its words', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'child-faults-')), logs = join(dir, 'logs'), avatar = join(logs, 'avatar.log');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(logs);
  appendFileSync(avatar, 'fault dance.stage 1767225600: of an earlier run\n');
  const faults = new ChildFaults(dir);
  appendFileSync(avatar, 'AAC_TUG cloth\nfault photo.filter 1767225601: Secret song: out of device memory\r\n[    12.345] fault draw.canvas 1767225602: no\n[    12.400] fault draw.canvas 1767225603: no\n[    12.500] fault draw.canvas 1767225607: no\nfault dance.fa');
  appendFileSync(join(logs, 'helper.log'), 'ac-helper: started\nfault input.activity 1767225604: dropped\n');
  faults.collect();
  appendFileSync(avatar, 'ce 1767225605: cut in two\n');
  copyFileSync(avatar, `${avatar}.1`);
  truncateSync(avatar, 0);
  appendFileSync(avatar, 'fault made.up 1767225606: x\n');
  faults.collect();
  faults.collect();
  await flushLogs();
  const lines = readFileSync(join(logs, 'error.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as Record<string, unknown>);
  assert.deepEqual(lines.map((r) => [r.component, r.code, r.message, r.cause, (Date.parse(r.t as string) / 1000) % 100, r.count]), [
    ['host', 'part_failed', 'photo.filter', 'gpu_out_of_memory', 1, 1], ['host', 'part_failed', 'draw.canvas', 'internal', 2, 1], ['helper', 'part_failed', 'input.activity', 'internal', 4, 1],
    ['host', 'part_failed', 'draw.canvas', 'internal', 7, 2], ['host', 'part_failed', 'dance.face', 'internal', 5, 1], ['host', 'part_failed', 'made.up', 'internal', 6, 1]]);
  const reports = lines.map((line) => reportOf({ ...line, build: '0.3.5-20270105.1+0000000' }, { os: 'mac 27.3', machine: {} }, 1, WORDS)!);
  assert.deepEqual(reports.map((r) => r.operation), ['photo.filter', 'draw.canvas', 'input.activity', 'draw.canvas', 'dance.face', undefined]);
  assert.ok(reports.every(isReport) && !JSON.stringify(reports).includes('Secret'));
});

test('a log that cannot be read holds up neither the start nor the other log, and is read on from its place later',
  { skip: process.platform === 'win32' && 'Windows reads a directory as an empty file and ignores mode 0' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'child-faults-')), logs = join(dir, 'logs'), avatar = join(logs, 'avatar.log'), away = join(dir, 'away.log');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(logs);
  appendFileSync(avatar, 'fault of.earlier 1767225600: run\n'.repeat(20));
  chmodSync(logs, 0);
  const faults = new ChildFaults(dir);
  chmodSync(logs, 0o700);
  faults.collect();
  appendFileSync(avatar, 'fault first.one 1767225601: x\n');
  faults.collect();
  renameSync(avatar, away);
  mkdirSync(avatar);
  appendFileSync(join(logs, 'helper.log'), 'fault the.other 1767225602: x\n');
  faults.collect();
  rmSync(avatar, { recursive: true });
  renameSync(away, avatar);
  appendFileSync(avatar, 'fault second.one 1767225603: x\n');
  faults.collect();
  await flushLogs();
  assert.deepEqual(readFileSync(join(logs, 'error.jsonl'), 'utf8').trim().split('\n').map((l) => (JSON.parse(l) as { message: string }).message), ['first.one', 'the.other', 'second.one']);
});
