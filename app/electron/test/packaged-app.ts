// The packaged app fixture of packaged.test.ts: an app as package_app.py lays it out.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { ShellPlatform } from '../../../protocol/ui-bridge/shell.mts';
import { flushLogs } from '../src/main/log.ts';

const ID = 'local.agenticcomplex.distribution-test';
function write(path: string, text: string | Buffer, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}

export function temp(t: { after: (fn: () => Promise<void>) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'packaged-'));
  t.after(async () => {
    await flushLogs();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/**
 * An app at `<root>/Agentic Complex.app` as package_app.py lays it out: the renderer in `Contents`, every
 * other component in `Resources/components`. On Windows the portable directory `<root>/Agentic Complex`
 * takes the place of `Contents`, with the renderer in `bin` and `resources` below it.
 */
export function packagedApp(root: string, os: ShellPlatform = 'mac') {
  const windows = os === 'windows';
  const app = join(root, windows ? 'Agentic Complex' : 'Agentic Complex.app'), contents = windows ? app : join(app, 'Contents');
  const resources = join(contents, windows ? 'resources' : 'Resources'), platform = windows ? 'windows-x64' : 'macos-arm64';
  write(join(contents, windows ? 'bin/efw.exe' : 'MacOS/AgenticComplexMetalAvatar'), '', 0o755);
  const parts: { id: string; entrypoints: Record<string, string>; files: Record<string, string | Buffer> }[] = [
    { id: 'web-ui', entrypoints: { index: 'ui/main.html' }, files: { 'ui/main.html': '<p>', 'ui/art/brand/mark.png': 'png', 'ui-bridge/routes.json': '{}' } },
    windows ? { id: 'runtime.python', entrypoints: { python: 'python.exe' }, files: { 'python.exe': '' } }
      : { id: 'runtime.python', entrypoints: { python: 'bin/agentic-complex-python' }, files: { 'bin/agentic-complex-python': '#!/bin/sh\n' } },
    { id: 'agentd', entrypoints: { server: 'agentd/server.py' }, files: { 'agentd/server.py': '', 'agentd/character_tool.py': '' } },
    { id: 'harness.pi', entrypoints: { node: 'node/bin/node' }, files: { 'node/bin/node': '' } },
  ];
  for (const part of parts) {
    const dir = join(resources, 'components', part.id);
    for (const [path, text] of Object.entries(part.files)) write(join(dir, 'payload', path), text, path.startsWith('bin/') ? 0o755 : 0o644);
    write(join(dir, 'component.json'), JSON.stringify({ id: part.id, version: '1', bytes: 0, entrypoints: part.entrypoints, platform }));
  }
  const distribution = { schema: 'endfield-distribution/v3', id: ID, layout: 'portable', port: 48810,
    buildVersion: '20261126.1' };
  write(join(resources, 'distribution.json'), JSON.stringify(distribution));
  const supportBase = join(root, 'support');
  return {
    resources, bundle: join(resources, 'components'), supportBase, support: join(supportBase, ID),
    options: { resources, supportBase, agentdStateDir: join(root, 'agentd-state'), platform: os },
    edit(change: (d: typeof distribution) => void) {
      change(distribution);
      write(join(resources, 'distribution.json'), JSON.stringify(distribution));
    },
  };
}
