// IPC channel names between main and preload come from src/common/channels.ts only; the page session's pushes use its channel.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { test } from 'node:test';
import { BRIDGE_PUSH } from '../src/common/channels.ts';
import { pageSessionFor } from '../src/common/page.ts';

const SRC = new URL('../src/', import.meta.url);
/** An `ipcMain`/`ipcRenderer` call or a `webContents.send` whose channel is a string literal. */
const LITERAL_CHANNEL = /\bipc(?:Main|Renderer)\s*\.\s*\w+\s*\(\s*['"`]|\b(?:webContents|contents|sender)\s*\.\s*send\s*\(\s*['"`]/;

test('the channel pattern finds a literal channel and passes a constant', () => {
  for (const line of [`ipcMain.handle('files:adopt', f)`, `ipcRenderer.sendSync("bridge:boot")`, 'win.webContents.send(`preview:hide`)',
    `contents.send('bridge:push', 1)`, `e.sender.send('x')`]) assert.match(line, LITERAL_CHANNEL, line);
  for (const line of ['ipcMain.handle(FILES_ADOPT, f)', 'contents.send(BRIDGE_PUSH, 1)', `contents.on('dom-ready', f)`]) {
    assert.doesNotMatch(line, LITERAL_CHANNEL, line);
  }
});

test('no file under src names an IPC channel with a string literal', () => {
  const found: string[] = [];
  for (const file of readdirSync(SRC, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts'))) {
    readFileSync(new URL(file, SRC), 'utf8').split('\n').forEach((line, i) => {
      if (LITERAL_CHANNEL.test(line)) found.push(`src/${file}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(found, []);
});

test('a page session pushes over BRIDGE_PUSH until its contents are destroyed', () => {
  const sent: unknown[][] = [];
  let destroyed = false;
  const page = pageSessionFor({ isDestroyed: () => destroyed, send: (...args: unknown[]) => { sent.push(args); } });
  page.push(page.generation, 3, 'events', 'reload', null);
  destroyed = true;
  page.push(page.generation, 4, 'events', 'reload', null);
  assert.deepEqual(sent, [[BRIDGE_PUSH, 3, 'events', 'reload', null]]);
});
