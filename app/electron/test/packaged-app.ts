// The packaged app fixture of packaged.test.ts and packaged-progress.test.ts: an app as package_app.py lays it out, and
// the agentd seed tools as a fake `run` port.
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { ShellPlatform } from '../src/common/config.ts';
import { treeHash } from '../src/main/components.ts';
import type { PackagedPorts } from '../src/main/packaged.ts';

export const ID = 'local.agenticcomplex.distribution-test';
export const ZERO = '0'.repeat(64);
export const sha256 = (text: string | Buffer) => createHash('sha256').update(text).digest('hex');
export function write(path: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, mode);
}

export function temp(t: { after: (fn: () => void) => void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'packaged-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** A library `character_tool.py compose` would make: one text-only character `fixture`; `version` changes its bytes. */
export function library(version: string): Record<string, string> {
  return {
    'current.json': JSON.stringify({ schema: 'endfield-character-library/v1', default_character: 'fixture',
      characters: [{ id: 'fixture', version, definition: { file: 'packages/fixture/character.json' } }] }),
    'packages/fixture/character.json': JSON.stringify({ id: 'fixture', display: { name: { 'zh-Hans': '测试角色' } } }),
  };
}

/** The agentd seed tools: compose writes `library(seed.version)` to `--output`; distribution_seed.py copies the seed there. */
export function fakeTools(seed = { version: '1' }) {
  const calls: { tool: string; args: string[]; log?: string }[] = [];
  const pruneCalls: { file: string; args: string[] }[] = [];
  const ports: PackagedPorts = {
    async run(file, args, log) {
      if (args.at(-3) === 'prune') {
        pruneCalls.push({ file, args });
        return { status: 0, stderr: '' };
      }
      calls.push({ tool: basename(args.find((a) => a.endsWith('.py'))!), args, log });
      const output = args[args.indexOf('--output') + 1]!;
      for (const [path, text] of Object.entries(library(seed.version))) write(join(output, path), text);
      return { status: 0, stderr: '' };
    },
  };
  return { calls, pruneCalls, ports };
}

/**
 * An app at `<root>/Agentic Complex.app` as package_app.py lays it out: host and renderer placed in `Contents`; `portable`
 * puts every other component in `Resources/components` beside the lock, `split` keeps web-ui there and the rest in
 * `<root>/components` with `index.json`. On Windows the portable directory `<root>/Agentic Complex` takes the place of
 * `Contents`, with the shell's exe in it, the renderer's in `bin` and `resources` below it.
 */
export function packagedApp(root: string, layout: 'portable' | 'split' = 'portable', os: ShellPlatform = 'mac') {
  const windows = os === 'windows';
  const app = join(root, windows ? 'Agentic Complex' : 'Agentic Complex.app'), contents = windows ? app : join(app, 'Contents');
  const resources = join(contents, windows ? 'resources' : 'Resources'), platform = windows ? 'windows-x64' : 'macos-arm64';
  const host = windows ? 'Agentic Complex.exe' : 'MacOS/AgenticComplex', renderer = windows ? 'efw.exe' : 'MacOS/AgenticComplexMetalAvatar';
  const rendererPlaced = windows ? 'bin/efw.exe' : renderer;
  const parts: { id: string; entrypoints: Record<string, string>; placed?: Record<string, string>; files: Record<string, string> }[] = [
    { id: 'host', entrypoints: { executable: host }, placed: { [host]: host }, files: {} },
    { id: 'renderer', entrypoints: { executable: renderer }, placed: { [renderer]: rendererPlaced }, files: {} },
    { id: 'web-ui', entrypoints: { index: 'ui/main.html' }, files: { 'ui/main.html': '<p>', 'ui/art/brand/mark.png': 'png', 'ui-bridge/routes.json': '{}' } },
    windows ? { id: 'runtime.python', entrypoints: { python: 'python.exe' }, files: { 'python.exe': '' } }
      : { id: 'runtime.python', entrypoints: { python: 'bin/python3' }, files: { 'bin/python3': '#!/bin/sh\n' } },
    { id: 'agentd', entrypoints: { launcher: 'agentd_launcher.py' },
      files: { 'agentd_launcher.py': '', 'agentd/character_tool.py': '', 'agentd/distribution_seed.py': '' } },
    { id: 'harness.pi', entrypoints: { node: 'node/bin/node' }, files: { 'node/bin/node': '' } },
    { id: 'characters.fixture', entrypoints: {}, files: { 'character.json': '{"id": "fixture"}' } },
  ];
  const refs: Record<string, unknown>[] = [];
  for (const part of parts) {
    const beside = layout === 'split' && !['host', 'renderer', 'web-ui'].includes(part.id);
    const dir = join(beside ? root : resources, 'components', part.id), payload = join(dir, 'payload');
    for (const target of Object.values(part.placed ?? {})) write(join(contents, target), '', 0o755);
    mkdirSync(payload, { recursive: true });
    for (const [path, text] of Object.entries(part.files)) write(join(payload, path), text, path.startsWith('bin/') ? 0o755 : 0o644);
    const tree = part.placed ? { sha256: ZERO, files: 1, bytes: 0 } : treeHash(payload);
    write(join(dir, 'component.json'), JSON.stringify({
      schema: 'endfield-component/v1', id: part.id, version: '1', tree_sha256: tree.sha256, files: tree.files, bytes: tree.bytes,
      entrypoints: part.entrypoints, platform,
      // As tools/release/package_app.py and build_components.py declare them.
      provides: part.id === 'agentd' ? { C6: '1', C9: '1' } : {},
      requires: ({ host: { C6: '1', C9: '1' }, agentd: { 'runtime.python': '1' } } as Record<string, object>)[part.id] ?? {},
      ...(part.placed ? { placed: part.placed } : {}),
    }));
    if (part.placed) rmSync(payload, { recursive: true });
    if (part.id !== 'host') refs.push({ id: part.id, version: '1', tree_sha256: tree.sha256, ...(beside ? { dir: part.id, manifest_sha256: sha256(readFileSync(join(dir, 'component.json'))) } : { placement: 'bundle' }) });
  }
  if (layout === 'split') {
    write(join(root, 'components/index.json'), JSON.stringify({ schema: 'endfield-components-index/v1', components: refs.filter((r) => 'dir' in r) }));
    write(join(resources, 'components-index.json'), readFileSync(join(root, 'components/index.json'), 'utf8'));
  } else {
    write(join(resources, 'composition.lock.json'), JSON.stringify({ schema: 'endfield-composition/v1', edition: 'portable',
      platform, created_at: '2026-11-20T00:00:00Z', host: { id: 'host', version: '1', tree_sha256: ZERO }, components: refs }));
  }
  const distribution = { schema: 'endfield-distribution/v3', id: ID, layout, port: 48810,
    buildVersion: '20261126.1', defaultCharacter: 'fixture' as string | null };
  write(join(resources, 'distribution.json'), JSON.stringify(distribution));
  const supportBase = join(root, 'support');
  return {
    app, contents, resources, bundle: join(resources, 'components'), supportBase, support: join(supportBase, ID),
    options: { resources, supportBase, agentdStateDir: join(root, 'agentd-state'), platform: os },
    edit(change: (d: typeof distribution) => void) {
      change(distribution);
      write(join(resources, 'distribution.json'), JSON.stringify(distribution));
    },
  };
}
