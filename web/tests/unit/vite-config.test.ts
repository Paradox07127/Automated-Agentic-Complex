// @vitest-environment node
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { UserConfigFnObject } from 'vite';
import { expect, it } from 'vitest';
import { inside } from '../../scripts/check-boundary.mjs';
import config from '../../vite.config';

const WEB = fileURLToPath(new URL('../../', import.meta.url));

it('the app build drops demo modules and keeps every product module that has side effects', () => {
  const { moduleSideEffects } = (config as UserConfigFnObject)({ mode: 'app', command: 'build' }).build!.rolldownOptions!.treeshake as { moduleSideEffects: (id: string) => boolean };
  const sources = readdirSync(`${WEB}src`, { recursive: true, encoding: 'utf8' }).map((f) => `src/${f.replaceAll('\\', '/')}`).filter((f) => /\.tsx?$/.test(f));
  expect(sources.filter((f) => moduleSideEffects(`${WEB}${f}`) === inside(f))).toEqual([]);
});
