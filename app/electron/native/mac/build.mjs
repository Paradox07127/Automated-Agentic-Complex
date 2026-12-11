// Compiles preview.m into a Node-API addon with the Xcode clang. Node-API is ABI-stable, so the pinned node-api-headers
// serve the Node inside the pinned Electron; NAPI_VERSION holds the addon to what Electron 45's Node 24 has.
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

export function buildPreviewAddon(out) {
  const include = createRequire(import.meta.url)('node-api-headers').include_dir;
  mkdirSync(dirname(out), { recursive: true });
  execFileSync('xcrun', ['clang', '-bundle', '-undefined', 'dynamic_lookup', '-fobjc-arc', '-O2', '-Wall', '-Werror',
    '-DNAPI_VERSION=8', '-mmacosx-version-min=15.0', `-I${include}`, '-framework', 'AppKit', '-framework', 'IOSurface',
    join(import.meta.dirname, 'preview.m'), '-o', out], { stdio: 'inherit' });
}
