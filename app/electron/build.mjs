// Bundles the main process to dist/main.mjs and the preload to dist/preload.cjs (a sandboxed preload is one CommonJS file), and
// compiles the platform's preview addon to dist/native/preview.node.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { agentdSources } from './sources.mjs';
import { buildPreviewAddon } from './native/mac/build.mjs';
import { buildPreviewAddonWin } from './native/win/build.mjs';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const git = execFileSync('git', ['rev-parse', '--short=10', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim();
// The release profile's `ui_art` and `game_ui` (relative to the checkout), the profile chosen as tools/release/release.py's
// default_profile chooses it; Node reads it because a Windows build host has no python3.
const localProfile = join(repo, 'private/release/release.json');
const profile = resolve(repo, process.env.AAC_RELEASE_PROFILE || (existsSync(localProfile) ? localProfile : 'app/packaging/release.json'));
const settings = JSON.parse(readFileSync(profile, 'utf8'));
const uiArt = settings.ui_art ?? '', gameUi = settings.game_ui ?? '';
// The GitHub repository whose stable releases update a packaged app (protocol/ids.json urls.update_repo); a test build
// points AAC_UPDATE_REPO at another one.
const updateRepo = process.env.AAC_UPDATE_REPO || 'https://github.com/Paradox07127/Automated-Agentic-Complex';

// Where error reports go (protocol/ids.json urls.error_reports). A build with AAC_REPORT_URL sends to that address, from a
// checkout too.
const reports = { url: process.env.AAC_REPORT_URL ?? JSON.parse(readFileSync(join(repo, 'protocol/ids.json'), 'utf8')).urls.error_reports,
  anywhere: process.env.AAC_REPORT_URL !== undefined };

// velopack loads its native .node from its own directory, so it stays in node_modules (package_windows.py ships it).
const shared = { bundle: true, platform: 'node', target: 'node24', external: ['electron', 'velopack'], sourcemap: 'linked', logLevel: 'warning' };
await build({ ...shared, entryPoints: ['src/main/entry.ts'], format: 'esm', outfile: 'dist/main.mjs',
  define: { AAC_BUILD_GIT: JSON.stringify(git), AAC_UI_ART: JSON.stringify(uiArt), AAC_GAME_UI: JSON.stringify(gameUi), AAC_UPDATE_REPO: JSON.stringify(updateRepo),
    AAC_AGENTD_SOURCES: JSON.stringify(agentdSources(repo)), AAC_REPORTS: JSON.stringify(reports) } });
await build({ ...shared, entryPoints: ['src/preload/index.ts'], format: 'cjs', outfile: 'dist/preload.cjs' });
if (process.platform === 'darwin') buildPreviewAddon('dist/native/preview.node');
else if (process.platform === 'win32') buildPreviewAddonWin('dist/native/preview.node');
