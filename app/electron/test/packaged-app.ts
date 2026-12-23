// The packaged app fixture of packaged.test.ts: an app as package_app.py lays it out, and
// the agentd seed tools as a fake `run` port.
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { PackagedPorts } from '../src/main/packaged.ts';
import { packageBytes, writeLibrary } from './character-package.ts';
import type { ShellPlatform } from '../../../protocol/ui-bridge/shell.mts';

const ID = 'local.agenticcomplex.distribution-test';
function write(path: string, text: string | Buffer, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}

export function temp(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'packaged-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** agentd's character tool: `compose` writes a library of one text-only character `fixture` to `--output`; `composed` counts them. */
export function fakeTools() {
  const tools = {
    composed: 0,
    ports: {
      async run(_file: string, args: string[]) {
        if (args.includes('compose')) {
          tools.composed += 1;
          writeLibrary(args[args.indexOf('--output') + 1]!, [{ id: 'fixture', entries: { 'character.json': { id: 'fixture' } } }], { default_character: 'fixture' });
        }
        return { status: 0, stderr: '' };
      },
    } satisfies PackagedPorts,
  };
  return tools;
}

/**
 * An app at `<root>/Agentic Complex.app` as package_app.py lays it out: host and renderer placed in `Contents`, every
 * other component in `Resources/components` beside the lock. On Windows the portable directory `<root>/Agentic Complex`
 * takes the place of `Contents`, with the shell's exe in it, the renderer's in `bin` and `resources` below it.
 */
export function packagedApp(root: string, os: ShellPlatform = 'mac') {
  const windows = os === 'windows';
  const app = join(root, windows ? 'Agentic Complex' : 'Agentic Complex.app'), contents = windows ? app : join(app, 'Contents');
  const resources = join(contents, windows ? 'resources' : 'Resources'), platform = windows ? 'windows-x64' : 'macos-arm64';
  const host = windows ? 'Agentic Complex.exe' : 'MacOS/AgenticComplex', renderer = windows ? 'efw.exe' : 'MacOS/AgenticComplexMetalAvatar';
  const rendererPlaced = windows ? 'bin/efw.exe' : renderer;
  const parts: { id: string; entrypoints: Record<string, string>; placed?: Record<string, string>; files: Record<string, string | Buffer> }[] = [
    { id: 'host', entrypoints: { executable: host }, placed: { [host]: host }, files: {} },
    { id: 'renderer', entrypoints: { executable: renderer }, placed: { [renderer]: rendererPlaced }, files: {} },
    { id: 'web-ui', entrypoints: { index: 'ui/main.html' }, files: { 'ui/main.html': '<p>', 'ui/art/brand/mark.png': 'png', 'ui-bridge/routes.json': '{}' } },
    windows ? { id: 'runtime.python', entrypoints: { python: 'python.exe' }, files: { 'python.exe': '' } }
      : { id: 'runtime.python', entrypoints: { python: 'bin/python3' }, files: { 'bin/python3': '#!/bin/sh\n' } },
    { id: 'agentd', entrypoints: { launcher: 'agentd_launcher.py' },
      files: { 'agentd_launcher.py': '', 'agentd/character_tool.py': '' } },
    { id: 'harness.pi', entrypoints: { node: 'node/bin/node' }, files: { 'node/bin/node': '' } },
    { id: 'characters.fixture', entrypoints: {}, files: { 'fixture-1.0.0.acchar': packageBytes({ 'character.json': { id: 'fixture' } }) } },
  ];
  const refs: Record<string, unknown>[] = [];
  for (const part of parts) {
    const dir = join(resources, 'components', part.id), payload = join(dir, 'payload');
    for (const target of Object.values(part.placed ?? {})) write(join(contents, target), '', 0o755);
    mkdirSync(payload, { recursive: true });
    for (const [path, text] of Object.entries(part.files)) write(join(payload, path), text, path.startsWith('bin/') ? 0o755 : 0o644);
    write(join(dir, 'component.json'), JSON.stringify({
      schema: 'endfield-component/v1', id: part.id, version: '1', files: 1, bytes: 0,
      entrypoints: part.entrypoints, platform,
      // As tools/release/package_app.py and build_components.py declare them.
      provides: part.id === 'agentd' ? { C6: '1', C9: '1' } : {},
      requires: ({ host: { C6: '1', C9: '1' }, agentd: { 'runtime.python': '1' } } as Record<string, object>)[part.id] ?? {},
      ...(part.placed ? { placed: part.placed } : {}),
    }));
    if (part.placed) rmSync(payload, { recursive: true });
    if (part.id !== 'host') refs.push({ id: part.id, version: '1', placement: 'bundle' });
  }
  write(join(resources, 'composition.lock.json'), JSON.stringify({ schema: 'endfield-composition/v1', edition: 'portable',
    platform, created_at: '2026-11-20T00:00:00Z', host: { id: 'host', version: '1' }, components: refs }));
  const distribution = { schema: 'endfield-distribution/v3', id: ID, layout: 'portable', port: 48810,
    buildVersion: '20261126.1', defaultCharacter: 'fixture' as string | null };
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
