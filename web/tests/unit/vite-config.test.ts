// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { Plugin, UserConfigFnObject } from 'vite';
import { describe, expect, it } from 'vitest';
import { inside } from '../../scripts/check-boundary.mjs';
import config from '../../vite.config';

const WEB = fileURLToPath(new URL('../../', import.meta.url));
const SOURCES = (readdirSync(`${WEB}src`, { recursive: true, encoding: 'utf8' }) as string[])
  .map((f) => `src/${f.split('\\').join('/')}`)
  .filter((f) => /\.(ts|tsx)$/.test(f));

const appConfig = (config as UserConfigFnObject)({ mode: 'app', command: 'build' });

type KeyOf = (c: { id: string; sourceCode: string }) => string | undefined | null | false;

describe('vite.config', () => {
  it('the app build may drop exactly the modules check-boundary counts as demo code', () => {
    const treeshake = appConfig.build?.rolldownOptions?.treeshake as { moduleSideEffects: (id: string) => boolean };
    const differ = SOURCES.filter((f) => treeshake.moduleSideEffects(`${WEB}${f}`) === inside(f));
    expect(differ).toEqual([]);
  });

  it('a module holding import.meta.glob is kept out of vitest’s file cache, as its expansion depends on other files', () => {
    let keyOf: KeyOf | undefined;
    const plugin = (appConfig.plugins as Plugin[]).find((p) => p.name === 'glob-cache-key')!;
    (plugin.configureVitest as (c: { defineCacheKeyGenerator: (g: KeyOf) => void }) => void)({ defineCacheKeyGenerator: (g) => (keyOf = g) });
    const globs = SOURCES.map((f) => ({ id: `${WEB}${f}`, sourceCode: readFileSync(`${WEB}${f}`, 'utf8') })).filter((m) => m.sourceCode.includes('import.meta.glob'));
    expect(globs.length).toBeGreaterThan(0);
    expect(globs.filter((m) => keyOf!(m) !== false).map((m) => m.id.slice(WEB.length))).toEqual([]);
  });
});
