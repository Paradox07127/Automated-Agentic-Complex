import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { forgetLoginItem, openAtLogin, setNotificationId } from '../src/main/platform/index.ts';
import { type InstallationPorts, windowsDesktopShortcut } from '../src/main/platform/windows-installation.ts';
import { portableWindowsCopy } from '../src/main/platform/windows-notifications.ts';

test('the desktop shortcut comes and goes with its setting; a shortcut of the same name to another program is left alone', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'desktop-shortcut-')), link = join(folder, 'Agentic Complex.lnk'), launcher = join(folder, 'app.exe');
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  // A .lnk here is its ShortcutDetails as JSON.
  const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
  const ports = { app: { getName: () => 'Agentic Complex', getPath: () => folder }, shell: { readShortcutLink: read,
    writeShortcutLink: (path: string, operation: string, details: object) => {
      writeFileSync(path, JSON.stringify(operation === 'update' ? { ...read(path), ...details } : details));
      return true;
    } } } as unknown as InstallationPorts;
  const shortcut = (on?: boolean) => windowsDesktopShortcut(launcher, () => {}, on, ports);
  assert.deepEqual([shortcut(), shortcut(true), shortcut(), shortcut(false), shortcut()], [false, true, true, false, false]);
  const other = JSON.stringify({ target: join(folder, 'other.exe') });
  writeFileSync(link, other);
  assert.equal(shortcut(false), false);
  assert.throws(() => shortcut(true));
  assert.equal(readFileSync(link, 'utf8'), other);
});

test('start at login reads off once Windows\' Startup apps turned it off, and an uninstall leaves no login item', () => {
  // Electron names the Run value after the app id at the time of the call.
  const run = new Set<string>();
  let id = '', allowed = true;
  const app = {
    setAppUserModelId: (value: string) => { id = value; },
    setLoginItemSettings: ({ openAtLogin: on }: { openAtLogin?: boolean }) => { run[on ? 'add' : 'delete'](id); },
    getLoginItemSettings: () => ({ openAtLogin: run.has(id), executableWillLaunchAtLogin: run.has(id) && allowed }),
  } as unknown as Parameters<typeof forgetLoginItem>[0] & Parameters<typeof openAtLogin>[0];
  const reads = () => openAtLogin(app, false, 'app.exe', false, 'windows');
  setNotificationId(app, 'windows');
  app.setLoginItemSettings({ openAtLogin: true });
  assert.equal(reads(), true);
  allowed = false;
  assert.equal(reads(), false);
  id = 'electron.app.Agentic Complex';
  forgetLoginItem(app, 'app.exe', 'windows');
  assert.deepEqual([...run], []);
});

test('only a portable copy registers its own notifications, not the installed app', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'portable-')), executable = join(root, 'current', 'Agentic Complex.exe');
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'current'));
  assert.equal(portableWindowsCopy(executable, 'windows'), false);
  writeFileSync(join(root, '.portable'), '');
  assert.equal(portableWindowsCopy(executable, 'windows'), true);
});
