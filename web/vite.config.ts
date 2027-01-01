/// <reference types="vitest/config" />
import { createReadStream, existsSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { availableParallelism } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineConfig, searchForWorkspaceRoot } from 'vite';
import react from '@vitejs/plugin-react';

/** Sample data: the mock agentd, the fake bridge and every file named demo; shell/demo.ts reads the preview address and is none. */
const SAMPLE = /[\\/]src[\\/](mock|bridge[\\/]fake)[\\/]|((?<![\\/]shell)[\\/]demo|Demo)[^\\/]*$/;

/** The game's UI art the app carries; the public checkout has none. */
const GAME_UI = fileURLToPath(new URL('../private/ui-assets/game-ui', import.meta.url));
/** The pictures of the fake bridge's characters (VITE_AC_ART=1). */
const DEMO_CHARACTERS = fileURLToPath(new URL('../private/ui-assets/demo-characters', import.meta.url));
const TYPES: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', webp: 'image/webp', json: 'application/json', ogg: 'audio/ogg', bin: 'application/octet-stream' };

export default defineConfig(({ mode }) => ({
  base: './',
  plugins: [
    react(),
    {
      // A page opened in a plain browser wears the game's art, as in the app; the shell serves its own under the dev console.
      name: 'game-ui-art',
      apply: () => !process.env.EF_DEV_HMR_PORT && existsSync(GAME_UI),
      configureServer: (server) => {
        for (const [path, dir] of [['/game-ui', GAME_UI], ['/characters', DEMO_CHARACTERS]] as const)
          server.middlewares.use(path, (req, res, next) => {
            const file = join(dir, normalize(decodeURIComponent(new URL(req.url ?? '/', 'http://x').pathname)));
            const type = TYPES[file.slice(file.lastIndexOf('.') + 1)];
            if (!type || !existsSync(file)) return next();
            res.setHeader('Content-Type', type);
            createReadStream(file).pipe(res);
          });
      },
      transformIndexHtml: { order: 'pre', handler: (html, ctx) => (ctx.server ? html.replace('<html', '<html data-kit=""') : html) },
    },
    {
      // KaTeX names each font in three formats; Chromium reads the first.
      name: 'katex-woff2-only',
      enforce: 'pre',
      transform: (code, id) => (/[\\/]katex[\\/]dist[\\/]katex\.min\.css/.test(id) ? code.replace(/,url\([^)]*\.(?:woff|ttf)\) format\("\w+"\)/g, '') : undefined),
    },
    mode === 'app' && {
      name: 'no-sample-data',
      generateBundle(_options, bundle) {
        for (const chunk of Object.values(bundle)) {
          const found = chunk.type === 'chunk' && Object.keys(chunk.modules).find((id) => SAMPLE.test(id));
          if (found) this.error(`the app ships sample data: ${found} in ${chunk.fileName}`);
        }
      },
    },
  ],
  // It finds its worker and its WebAssembly beside itself.
  optimizeDeps: { exclude: ['jassub'], include: ['jassub > throughput'] },
  worker: { format: 'es' },
  server: {
    // The codex & help panel import docs/ entries `?raw`, which the dev server serves only from allowed directories.
    fs: { allow: [searchForWorkspaceRoot(process.cwd()), fileURLToPath(new URL('../docs', import.meta.url))] },
    // tools/dev/dev_console.py: the shell serves these pages on its own scheme, whose URLs carry no port, so the HMR client
    // dials the server's address itself.
    ...(process.env.EF_DEV_HMR_PORT ? { ws: { protocol: 'ws', host: '127.0.0.1', clientPort: Number(process.env.EF_DEV_HMR_PORT) } } : {}),
  },
  // GPL, which the app does not carry; Chromium has what it stands in for.
  resolve: { alias: { 'rvfc-polyfill': fileURLToPath(new URL('./src/features/character/none.ts', import.meta.url)) } },
  css: {
    modules: { localsConvention: 'camelCaseOnly' },
  },
  build: {
    // Beside the scripts, for error reports (tools/release/build_components.py keep_maps); the app ships none.
    sourcemap: 'hidden',
    // The inline polyfill would be blocked by the app's CSP (no inline script).
    modulePreload: { polyfill: false },
    // The CSP allows fonts only from agentic-complex-ui:, so no asset may be inlined as data:.
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: { main: 'main.html', stack: 'stack.html' },
      // The desktop scheme opens each file separately. Group the window's static imports
      // without making a small desktop panel load the window or its other panels.
      output: {
        codeSplitting: {
          groups: [
            // i18n awaits the selected language. Its shared text must not import i18n back.
            { name: 'translations', tags: ['$initial'], test: /[\\/]protocol[\\/]i18n[\\/]/ },
            { name: 'base', test: /[\\/](?:ErrBar\.tsx|devMode\.ts|useSystemTheme\.ts|LanguageRoot\.tsx)$/ },
            { name: 'panels', test: /[\\/]src[\\/]surfaces[\\/]desktop[\\/]/, entriesAware: true },
            { name: 'shell', test: /[\\/]src[\\/]shell[\\/]Layout\.tsx$/ },
          ],
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    pool: 'vmThreads',
    // Unset, each VM worker grows to totalmem / maxWorkers before it is recycled, so one run can fill the machine.
    vmMemoryLimit: '512MB',
    // GitHub's machine has 3 cores: more workers than cores make tests run into their time limit there.
    maxWorkers: Math.min(8, availableParallelism()),
    include: ['tests/unit/**/*.test.{ts,tsx}'],
    setupFiles: ['tests/unit/setup.ts'],
    testTimeout: 30_000,
  },
}));
