import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { test, type TestContext } from 'node:test';
import { adoptPasted, adoptPaths, clearPasted, dropOldPasted, filePage, PASTED_KEEP_MS } from '../src/main/ops/adopt.ts';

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

test('releasing a handle or ending the page deletes the pasted copies and keeps the user\'s own files', async (t) => {
  const dir = temp(t), page = new PageSession(() => {}), original = join(dir, 'original.png');
  writeFileSync(original, 'x');
  await adoptPaths([original], page.picked);
  const [item, released] = await adoptPasted([PNG, PNG], page, dir);
  const removed = page.picked.get(released!.handle)!.path, path = page.picked.get(item!.handle)!.path;
  page.release(released!.handle);
  assert.deepEqual([existsSync(removed), existsSync(path)], [false, true]);
  page.end();
  assert.deepEqual([existsSync(path), existsSync(original)], [false, true]);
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

test('old pasted images go; younger ones, those a draft still holds and other files in the folder stay', async (t) => {
  const support = temp(t), dir = join(support, 'pasted'), page = new PageSession(() => {}), draft = new PageSession(() => {});
  const paste = async (on: PageSession) => {
    const { handle } = (await adoptPasted([PNG], on, dir))[0]!;
    return { path: on.picked.get(handle)!.path, sent: () => on.picked.delete(handle) };
  };
  const old = await paste(page), young = await paste(page), drafted = await paste(draft), foreign = join(dir, 'notes.png');
  writeFileSync(foreign, 'x');
  old.sent();
  young.sent();
  const now = Date.now();
  for (const [path, age] of [[old.path, PASTED_KEEP_MS + 60_000], [young.path, PASTED_KEEP_MS - 60_000], [drafted.path, 2 * PASTED_KEEP_MS],
    [foreign, 2 * PASTED_KEEP_MS]] as const) utimesSync(path, (now - age) / 1000, (now - age) / 1000);
  dropOldPasted(support, now);
  assert.deepEqual(readdirSync(dir).map((name) => join(dir, name)).sort(), [young.path, drafted.path, foreign].sort());
});
