/// <reference types="vitest/config" />
import { createReadStream, existsSync, readdirSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defineConfig, searchForWorkspaceRoot } from 'vite';
import react from '@vitejs/plugin-react';

// Demo modules: the app build may drop them when nothing uses their exports, though their top-level code calls functions.
const DEMO = /\/src\/mock\/|\.demos\.tsx?$|\/src\/pages\/[^/]+\/demos\.ts$/;

/** The game's UI art the app carries; the public checkout has none. */
const GAME_UI = fileURLToPath(new URL('../private/ui-assets/game-ui', import.meta.url));

export default defineConfig(({ mode }) => ({
  base: './',
  plugins: [
    react(),
    {
      // A page opened in a plain browser wears the game's art, as in the app; the shell serves its own under the dev console.
      name: 'game-ui-art',
      apply: () => !process.env.EF_DEV_HMR_PORT && existsSync(GAME_UI),
      configureServer: (server) => {
        server.middlewares.use('/game-ui', (req, res, next) => {
          const file = join(GAME_UI, normalize(decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)));
          if (!/\.(png|json)$/.test(file) || !existsSync(file)) return next();
          res.setHeader('Content-Type', file.endsWith('.json') ? 'application/json' : 'image/png');
          createReadStream(file).pipe(res);
        });
      },
      transformIndexHtml: { order: 'pre', handler: (html, ctx) => (ctx.server ? html.replace('<html', '<html data-kit=""') : html) },
    },
    {
      // A cached import.meta.glob expansion must change when files are added or removed.
      name: 'glob-cache-key',
      configureVitest: ({ defineCacheKeyGenerator }) =>
        defineCacheKeyGenerator(({ id }) => {
          if (id.endsWith('/src/mock/index.ts')) return readdirSync(new URL('./src/mock', import.meta.url)).join();
          if (id.endsWith('/src/features/help/manual.ts') || id.endsWith('/src/features/codex/data.ts') || id.endsWith('/src/features/codex/images.ts')) {
            return readdirSync(new URL('../docs', import.meta.url), { recursive: true, encoding: 'utf8' }).sort().join();
          }
          return undefined;
        }),
    },
  ],
  server: {
    // The codex & help panel import docs/ entries `?raw`, which the dev server serves only from allowed directories.
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), fileURLToPath(new URL('../docs', import.meta.url))] },
    // tools/dev/dev_console.py: the shell serves these pages on its own scheme, whose URLs carry no port, so the HMR client
    // dials the server's address itself.
    ...(process.env.EF_DEV_HMR_PORT ? { ws: { protocol: 'ws', host: '127.0.0.1', clientPort: Number(process.env.EF_DEV_HMR_PORT) } } : {}),
  },
  css: {
    modules: { localsConvention: 'camelCaseOnly' },
  },
  build: {
    // The inline polyfill would be blocked by the app's CSP (no inline script).
    modulePreload: { polyfill: false },
    // The CSP allows fonts only from agentic-complex-ui:, so no asset may be inlined as data:.
    assetsInlineLimit: 0,
    rolldownOptions: {
      // The e2e build also carries the component demo mount the specs open; the shipped app does not.
      input: { main: 'main.html', stack: 'stack.html', ...(mode !== 'app' ? { catalog: 'tests/fixtures/catalog/index.html' } : {}) },
      ...(mode === 'app' ? { treeshake: { moduleSideEffects: (id: string) => !DEMO.test(id) } } : {}),
    },
  },
  test: {
    environment: 'jsdom',
    pool: 'vmThreads',
    // Unset, each VM worker grows to totalmem / maxWorkers before it is recycled, so one run can fill the machine.
    vmMemoryLimit: '512MB',
    maxWorkers: '50%',
    include: ['tests/unit/**/*.test.{ts,tsx}'],
    setupFiles: ['tests/unit/setup.ts'],
  },
}));
