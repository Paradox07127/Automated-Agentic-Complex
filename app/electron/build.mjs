// Bundles the main process to dist/main.mjs and the preload to dist/preload.cjs (a sandboxed preload is one CommonJS file), and
// compiles the platform's preview addon to dist/native/preview.node.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { buildPreviewAddon } from './native/mac/build.mjs';
import { buildPreviewAddonWin } from './native/win/build.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const git = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
// The release profile's `ui_art` (relative to the checkout), the profile chosen as tools/release/release.py's default_profile
// chooses it; Node reads it because a Windows build host has no python3.
const localProfile = join(repo, 'private/release/release.json');
const profile = process.env.AAC_RELEASE_PROFILE || (existsSync(localProfile) ? localProfile : join(repo, 'app/packaging/release.json'));
const uiArt = JSON.parse(readFileSync(profile, 'utf8')).ui_art ?? '';
// The GitHub repository whose stable releases update a packaged app (protocol/ids.json urls.update_repo); a test build
// points AAC_UPDATE_REPO at another one.
const updateRepo = process.env.AAC_UPDATE_REPO || 'https://github.com/Paradox07127/Automated-Agentic-Complex';

// velopack loads its native .node from its own directory, so it stays in node_modules (package_windows.py ships it).
const shared = { bundle: true, platform: 'node', target: 'node24', external: ['electron', 'velopack'], sourcemap: 'linked', logLevel: 'warning' };
await build({ ...shared, entryPoints: ['src/main/entry.ts'], format: 'esm', outfile: 'dist/main.mjs',
  define: { AAC_BUILD_GIT: JSON.stringify(git), AAC_UI_ART: JSON.stringify(uiArt), AAC_UPDATE_REPO: JSON.stringify(updateRepo) } });
await build({ ...shared, entryPoints: ['src/preload/index.ts'], format: 'cjs', outfile: 'dist/preload.cjs' });
const studio = join(repo, 'private/renderer/core/scene/scene_bridge.py');
if (existsSync(studio)) copyFileSync(studio, 'dist/scene_bridge.py');
else rmSync('dist/scene_bridge.py', { force: true });
if (process.platform === 'darwin') buildPreviewAddon('dist/native/preview.node');
else if (process.platform === 'win32') buildPreviewAddonWin('dist/native/preview.node');
