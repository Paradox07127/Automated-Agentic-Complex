import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';

/** The letter and digit keys a page still reads itself; 设置 › 快捷键 lists them as keys that cannot be changed. The log page is 开发者模式's. */
const FIXED = ['pages/mmd/Shelf.tsx a', 'pages/mmd/Shelf.tsx z', 'pages/tasks/Page.tsx f', 'pages/trace/Page.tsx a', 'pages/trace/Page.tsx c', 'pages/trace/Page.tsx j', 'surfaces/desktop/cmd/input/QuickInputBox.tsx j'];

it('a page takes its letter keys from the hot key rows of settings.json', () => {
  const root = join(import.meta.dirname, '../../src');
  const found = readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => /\.tsx?$/.test(f)).flatMap((f) =>
    [...readFileSync(join(root, f), 'utf8').matchAll(/\be\.(?:key|code)(?:\.toLowerCase\(\))? [!=]== '(?:Key|Digit)?([a-z0-9])'/gi)].map((m) => `${f.replaceAll('\\', '/')} ${m[1]!.toLowerCase()}`));
  expect([...new Set(found)].sort(), 'a new key needs a row in protocol/settings/settings.json and presses() in place of the letter').toEqual(FIXED);
});
