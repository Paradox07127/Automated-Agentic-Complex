import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, statSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MAX_SCOPE_FILES } from '../../../protocol/ui-bridge/shell.mts';
import { pastedImages } from '../src/common/adoption.ts';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { test, type TestContext } from 'node:test';
import { adoptPasted, adoptPaths, clearPasted, dropOldPasted, filePage } from '../src/main/ops/adopt.ts';

const temp = (t: TestContext) => {
  const dir = mkdtempSync(join(tmpdir(), 'adopt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const PNG = { type: 'image/png', data: new ArrayBuffer(2) };

test('a dropped file becomes a handle; a folder, a program, a missing file, an image over 5 MB and a document over 25 MB do not', async (t) => {
  const dir = temp(t), at = (name: string) => join(dir, name);
  writeFileSync(at('名单.xlsx'), 'abc');
  writeFileSync(at('program.exe'), 'x');
  mkdirSync(at('folder.md'));
  for (const [name, mb] of [['image.png', 5], ['report.pdf', 6], ['huge.pdf', 25]] as const) writeFileSync(at(name), new Uint8Array(mb * 1024 * 1024 + 1));
  const got = await adoptPaths(['名单.xlsx', 'program.exe', 'folder.md', 'gone.txt', 'image.png', 'report.pdf', 'huge.pdf'].map(at), new Map());
  assert.deepEqual(got.map((f) => f.displayName), ['名单.xlsx', 'report.pdf']);
});

test('what cannot be attached does not use up the places of the files and images beside it', async (t) => {
  const dir = temp(t), report = join(dir, 'report.pdf');
  writeFileSync(report, 'x');
  assert.equal((await adoptPaths([...Array(MAX_SCOPE_FILES).fill(join(dir, 'program.exe')), report], new Map())).length, 1);
  assert.equal((await adoptPaths(Array(MAX_SCOPE_FILES + 1).fill(report), new Map())).length, MAX_SCOPE_FILES);
  const text = { type: 'text/plain', data: new ArrayBuffer(2) };
  assert.deepEqual(pastedImages([...Array(MAX_SCOPE_FILES).fill(text), { ...PNG, name: 'x' }]), [PNG]);
  assert.equal(pastedImages(Array(MAX_SCOPE_FILES + 1).fill(PNG)).length, MAX_SCOPE_FILES);
});

test('releasing a handle or ending the page deletes the pasted copies and keeps the user\'s own files', async (t) => {
  const dir = temp(t), page = new PageSession(() => {}), original = join(dir, 'original.png');
  writeFileSync(original, 'x');
  await adoptPaths([original], page.picked);
  const pasted = join(dir, 'pasted'), [item, released] = await adoptPasted([PNG, PNG], page, pasted);
  if (process.platform !== 'win32') assert.equal(statSync(pasted).mode & 0o777, 0o700, 'other users of the Mac read neither the copies nor their names');
  const removed = page.picked.get(released!.handle)!.path, path = page.picked.get(item!.handle)!.path;
  page.release(released!.handle);
  assert.deepEqual([existsSync(removed), existsSync(path)], [false, true]);
  page.end();
  assert.deepEqual([existsSync(path), existsSync(original)], [false, true]);
});

test('a pasted copy that cannot be deleted keeps neither the other copies nor the subscriptions of an ended page', async (t) => {
  const dir = temp(t), page = new PageSession(() => {});
  const [held, other] = (await adoptPasted([PNG, PNG], page, dir)).map((item) => page.picked.get(item.handle)!.path);
  let cancelled = false;
  page.subscribe(0, 'state', 1, { subscribe: () => () => { cancelled = true; } });
  rmSync(held!);
  mkdirSync(held!);
  page.end();
  assert.deepEqual([cancelled, existsSync(other!), page.picked.size], [true, false, 0]);
});

test('an image still being pasted when the pasted ones are cleared leaves no copy and no handle', async (t) => {
  const support = temp(t), dir = join(support, 'pasted'), page = new PageSession(() => {});
  const pasting = adoptPasted([PNG], page, dir);
  clearPasted(support);
  await pasting.catch(() => {});
  assert.deepEqual([page.picked.size, existsSync(dir) ? readdirSync(dir) : []], [0, []]);
});

test('an image still being pasted when its page is left leaves no copy and no handle', async (t) => {
  const dir = temp(t), page = new PageSession(() => {}), pasting = adoptPasted([PNG], page, dir);
  page.end();
  assert.deepEqual([await pasting, page.picked.size, readdirSync(dir)], [[], 0, []]);
});

test('file IPC admits only the main surface at its trusted main frame', () => {
  const page = new PageSession(() => {}), mainFrame = { origin: ORIGIN }, foreign = { origin: 'null' };
  assert.equal(filePage({ sender: { mainFrame }, senderFrame: mainFrame }, { surface: 'main', page }), page);
  for (const [surface, frame, senderFrame] of [['stack', mainFrame, mainFrame], ['main', foreign, foreign], ['main', mainFrame, { origin: ORIGIN }],
    ['main', mainFrame, null]] as const) {
    assert.equal(filePage({ sender: { mainFrame: frame }, senderFrame }, { surface, page }), undefined);
  }
});

test('a pasted image goes after a week, not after six days, and another file in the folder never', async (t) => {
  const support = temp(t), dir = join(support, 'pasted'), page = new PageSession(() => {}), day = 24 * 3600;
  await adoptPasted([PNG, PNG], page, dir);
  const [old, young] = [...page.picked.values()].map((entry) => entry.path), foreign = join(dir, 'notes.png');
  writeFileSync(foreign, 'x');
  for (const [path, days] of [[old!, 8], [young!, 6], [foreign, 8]] as const) utimesSync(path, Date.now() / 1000 - days * day, Date.now() / 1000 - days * day);
  dropOldPasted(support);
  assert.deepEqual(readdirSync(dir).map((name) => join(dir, name)).sort(), [young, foreign].sort());
});
