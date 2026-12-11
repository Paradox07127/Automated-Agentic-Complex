// The preview's motion library (src/main/preview/library.ts) read from a v2 package.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { BridgeFailure } from '../src/common/bridge.ts';
import { loadMotionLibrary } from '../src/main/preview/library.ts';
import { type EntryContent, writeLibrary } from './character-package.ts';

test('each archive clip takes the first playable action that lists it, from the action rows named from the package root', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preview-library-'));
  try {
    const ref = (file: string) => ({ file });
    const catalog = writeLibrary(join(dir, 'library'), [{ id: 'si', entries: {
      'character.json': { id: 'si', display: { name: { 'zh-Hans': '斯' } }, components: { render: { native_bundle: ref('bundle.json') } } },
      'bundle.json': { characters: [{ id: 'si', actor_archive: ref('actor/manifest.json'), presentation: ref('presentation.json') }] },
      'actor/manifest.json': { clips: [{ name: 'idle', length: 1 }, { name: 'wave', length: 1 }, { name: 'walk', length: 1 }] },
      'presentation.json': { animation: { data: [ref('animation/actions.json')] }, interaction: { data: [ref('interaction/actions.json')] } },
      'animation/actions.json': { actions: [{ id: 'hello', clips: ['wave'] }, { id: 'stroll', section: 'move', clips: ['walk'] }] },
      'interaction/actions.json': { actions: [{ id: 'rest', clips: ['idle', 'wave'] }] },
    } }]);
    assert.deepEqual(loadMotionLibrary(catalog, 'si', 'mac')?.clips,
      [{ clip: 'idle', actionID: 'rest' }, { clip: 'wave', actionID: 'hello' }, { clip: 'walk', actionID: null }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a package the preview cannot play fails with a code of protocol/errors/errors.json', () => {
  const dir = mkdtempSync(join(tmpdir(), 'preview-library-'));
  try {
    const ref = (file: string) => ({ file });
    const character = (render: unknown) => ({ id: 'si', display: { name: { 'zh-Hans': '斯' } }, components: { render } });
    const role = { id: 'si', actor_archive: ref('actor/manifest.json'), presentation: ref('presentation.json') };
    const playable = { 'actor/manifest.json': { clips: [] }, 'presentation.json': {} };
    const cases: [Record<string, EntryContent>, string, 'mac' | 'windows'][] = [
      [{ 'character.json': character({}) }, 'preview_pack_load_failed', 'mac'],
      [{ 'character.json': character({ native_bundle: ref('../out.json') }) }, 'missing_or_escaping_file', 'mac'],
      [{ 'character.json': character({ native_bundle: ref('bundle.json') }), 'bundle.json': [] }, 'invalid_package', 'mac'],
      [{ 'character.json': character({ native_bundle: ref('bundle.json') }), 'bundle.json': { characters: [] } }, 'invalid_package', 'mac'],
      [{ 'character.json': character({ native_bundle: ref('bundle.json') }), 'bundle.json': { characters: [{ ...role, presentation: 'p' }] },
        ...playable }, 'invalid_package', 'mac'],
      [{ 'character.json': character({ native_bundle: ref('bundle.json') }), 'bundle.json': { characters: [role] }, ...playable },
        'pack_frame_missing', 'windows'],
    ];
    for (const [i, [entries, code, platform]] of cases.entries()) {
      const catalog = writeLibrary(join(dir, `library-${i}`), [{ id: 'si', entries }]);
      assert.throws(() => loadMotionLibrary(catalog, 'si', platform), (e: unknown) => e instanceof BridgeFailure && e.code === code, `case ${i}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
