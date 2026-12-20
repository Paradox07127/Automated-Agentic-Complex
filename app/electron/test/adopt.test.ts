import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PageSession } from '../src/common/page.ts';
import { ORIGIN } from '../src/common/ui.ts';
import { test } from 'node:test';
import { adoptPasted, adoptPaths, filePage } from '../src/main/ops/adopt.ts';

test('dropped paths: a regular file of a scope type becomes a scope_file handle; folders, other types and missing files do not', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'adopt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, '名单.xlsx'), 'abc');
  writeFileSync(join(dir, 'program.exe'), 'x');
  mkdirSync(join(dir, 'folder.md'));
  const picked = new Map<string, { purpose: string; path: string }>();
  const got = await adoptPaths([join(dir, '名单.xlsx'), join(dir, 'program.exe'), join(dir, 'folder.md'), join(dir, 'gone.txt'), '', 7], picked);
  assert.equal(got.length, 1);
  assert.equal(got[0]!.displayName, '名单.xlsx');
  assert.equal(got[0]!.size, 3);
  assert.deepEqual(picked.get(got[0]!.handle), { purpose: 'scope_file', path: join(dir, '名单.xlsx') });
  assert.deepEqual(await adoptPaths('not a list', picked), []);
});

test('an oversized dropped image (>5 MB) is refused, while PDFs and documents up to 25 MB are accepted', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'bounded-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const img = join(dir, 'image.png');
  const pdf = join(dir, 'report.pdf');
  const hugePdf = join(dir, 'huge.pdf');
  writeFileSync(img, new Uint8Array(5 * 1024 * 1024 + 1));
  writeFileSync(pdf, new Uint8Array(6 * 1024 * 1024));
  writeFileSync(hugePdf, new Uint8Array(25 * 1024 * 1024 + 1));
  const got = await adoptPaths([img, pdf, hugePdf], new Map());
  assert.equal(got.length, 1);
  assert.equal(got[0]!.displayName, 'report.pdf');
  assert.equal(got[0]!.size, 6 * 1024 * 1024);
});

test('ending the page deletes its pasted copies and preserves original files', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'owned-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const page = new PageSession(() => {});
  const original = join(dir, 'original.png');
  writeFileSync(original, new Uint8Array(1));
  await adoptPaths([original], page.picked);
  const [item, remove] = await adoptPasted(Array(2).fill({ type: 'image/png', data: new ArrayBuffer(2) }), page, dir);
  const removed = page.picked.get(remove!.handle)!.path;
  page.release(remove!.handle);
  assert.equal(existsSync(removed), false);
  const path = page.picked.get(item!.handle)!.path;
  page.end();
  assert.equal(existsSync(path), false);
  assert.equal(existsSync(original), true);
});

test('file IPC admits only the registered main surface at its trusted main frame', () => {
  const page = new PageSession(() => {});
  for (const surface of ['main', 'onboarding', 'stack'] as const) {
    for (const origin of [ORIGIN, 'null']) {
      const mainFrame = { origin };
      for (const senderFrame of [mainFrame, { origin }, null]) {
        assert.equal(filePage({ sender: { mainFrame }, senderFrame }, { surface, page }),
          surface === 'main' && origin === ORIGIN && senderFrame === mainFrame ? page : undefined);
      }
    }
  }
});
