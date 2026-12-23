import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { ShortcutDetails } from 'electron';
import { IDS } from '../src/common/config.ts';
import { type InstallationPorts, windowsDesktopShortcut } from '../src/main/platform/windows-installation.ts';

const PACKAGER = new URL('../../../tools/release/package_windows.py', import.meta.url);

/** A desktop folder, with the launcher beside it, whose .lnk files are their ShortcutDetails as JSON, and every writeShortcutLink call made on it. */
function desktop() {
  const folder = mkdtempSync(join(tmpdir(), 'desktop-shortcut-'));
  const writes: { operation: string; details: ShortcutDetails }[] = [];
  const read = (path: string): ShortcutDetails => JSON.parse(readFileSync(path, 'utf8')) as ShortcutDetails;
  const ports: InstallationPorts = {
    app: { getName: () => 'Agentic Complex', getPath: () => folder },
    shell: {
      readShortcutLink: read,
      writeShortcutLink: ((path: string, operation: string, details: ShortcutDetails) => {
        writes.push({ operation, details });
        writeFileSync(path, JSON.stringify(operation === 'update' ? { ...read(path), ...details } : details));
        return true;
      }) as InstallationPorts['shell']['writeShortcutLink'],
    },
  };
  return { folder, writes, ports, launcher: join(folder, 'AgenticComplex', 'Agentic Complex.exe'), link: join(folder, 'Agentic Complex.lnk'), read, done: () => rmSync(folder, { recursive: true, force: true }) };
}

test('the desktop shortcut carries the AppUserModelID the shell sets and the Start menu shortcut is packed with', (t) => {
  const d = desktop();
  t.after(d.done);
  const packed = /^SHORTCUT_APP_ID = '([^']+)'$/m.exec(readFileSync(PACKAGER, 'utf8'))?.[1];
  assert.equal(packed, IDS.appId);
  assert.equal(windowsDesktopShortcut(d.launcher, () => {}, true, d.ports), true);
  assert.deepEqual(d.writes.map((w) => [w.operation, w.details.appUserModelId]), [['create', IDS.appId]]);
  assert.equal(d.read(d.link).appUserModelId, IDS.appId);
});

test('a desktop shortcut of ours without the AppUserModelID gets it; one to another program is left as it is', (t) => {
  const d = desktop();
  t.after(d.done);
  writeFileSync(d.link, JSON.stringify({ target: d.launcher, appUserModelId: '' }));
  assert.equal(windowsDesktopShortcut(d.launcher, () => {}, undefined, d.ports), true);
  assert.deepEqual(d.writes, [{ operation: 'update', details: { target: d.launcher, appUserModelId: IDS.appId } }]);
  assert.equal(windowsDesktopShortcut(d.launcher, () => {}, undefined, d.ports), true);
  assert.equal(d.writes.length, 1);

  writeFileSync(d.link, JSON.stringify({ target: join(d.folder, 'Other', 'other.exe'), appUserModelId: '' }));
  assert.equal(windowsDesktopShortcut(d.launcher, () => {}, undefined, d.ports), false);
  assert.equal(d.writes.length, 1);
});
