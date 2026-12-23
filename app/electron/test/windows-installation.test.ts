import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type InstallationPorts, windowsDesktopShortcut } from '../src/main/platform/windows-installation.ts';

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
