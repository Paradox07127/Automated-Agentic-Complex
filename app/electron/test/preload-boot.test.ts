// Preload boot handoff via `additionalArguments` (`--ac-bridge-boot=`): skips synchronous `sendSync(BRIDGE_BOOT)` when
// provided, expands compact `BridgeBootSpec` locally, and falls back safely to `sendSync` when absent or malformed.
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test } from 'node:test';
import { boot } from '../src/common/bridge.ts';
import { MEDIA_ROLE, PANEL_ROLE } from '../src/common/capture.ts';
import { BRIDGE_BOOT } from '../src/common/channels.ts';

let sendSyncCalls = 0;
let executedArgs: unknown[] | null = null;
const handlers = new Map<string, (...args: unknown[]) => void>();
const expectedSpec = {
  surface: 'stack' as const,
  platform: 'windows' as const,
  helperOps: ['ptt.register', 'mic.start'],
  avatarCapabilities: ['action_loop'],
  avatarHost: true,
  language: 'en' as const,
};

// Minimal electron stub so importing preload/index.ts runs without an Electron runtime.
(globalThis as Record<string, unknown>).__preloadBootElectron = {
  ipcRenderer: {
    sendSync: (channel: string) => {
      assert.equal(channel, BRIDGE_BOOT);
      sendSyncCalls += 1;
      return boot('main');
    },
    invoke: async () => ({ ok: true, value: null }),
    on: (channel: string, fn: (...args: unknown[]) => void) => handlers.set(channel, fn),
  },
  contextBridge: {
    executeInMainWorld: ({ args }: { args: unknown[] }) => { executedArgs = args; },
  },
  sharedTexture: { setSharedTextureReceiver() {} },
  webUtils: { getPathForFile: () => '' },
};
const STUB = [
  'const e = globalThis.__preloadBootElectron;',
  'export const ipcRenderer = e.ipcRenderer;',
  'export const contextBridge = e.contextBridge;',
  'export const sharedTexture = e.sharedTexture;',
  'export const webUtils = e.webUtils;',
].join('\n');
registerHooks({
  resolve: (specifier, context, next) => (specifier === 'electron'
    ? { url: `data:text/javascript,${encodeURIComponent(STUB)}`, shortCircuit: true } : next(specifier, context)),
});

// Pre-populate process.argv with a compact boot argument BEFORE importing preload/index.ts.
const encoded = `--ac-bridge-boot=${Buffer.from(JSON.stringify(expectedSpec), 'utf8').toString('base64url')}`;
const savedArgv = process.argv;
process.argv = [...savedArgv, encoded];
let mod: typeof import('../src/preload/index.ts');
try {
  mod = await import('../src/preload/index.ts');
} finally {
  process.argv = savedArgv;
}

test('preload boot from additionalArguments installs the bridge synchronously without calling ipcRenderer.sendSync', () => {
  assert.equal(sendSyncCalls, 0, 'sendSync(BRIDGE_BOOT) must not run when --ac-bridge-boot is present');
  assert.ok(executedArgs !== null, 'contextBridge.executeInMainWorld ran');
  assert.deepEqual(
    executedArgs[0],
    boot(expectedSpec.surface, expectedSpec.platform, expectedSpec.helperOps, expectedSpec.avatarCapabilities, expectedSpec.avatarHost, expectedSpec.language),
  );
  assert.equal(executedArgs[3], undefined, 'stack surface gets no main-only file drop channels');
});

test('encodeBridgeBoot and readBridgeBoot round-trip compact specs and full Boot payloads on mac and windows', () => {
  for (const surface of ['main', 'stack', 'onboarding'] as const) {
    for (const platform of ['mac', 'windows'] as const) {
      const compactArg = mod.encodeBridgeBoot({ surface, platform, helperOps: null, avatarCapabilities: null, avatarHost: true, language: 'zh-Hans' });
      assert.ok(compactArg.startsWith(mod.BRIDGE_BOOT_ARG));
      assert.ok(compactArg.length < 512, 'compact spec stays tiny for Windows argv limits');
      const expected = boot(surface, platform, null, null, true, 'zh-Hans');
      assert.deepEqual(mod.readBridgeBoot(['electron', compactArg]), expected);

      const fullArg = mod.encodeBridgeBoot(expected);
      assert.deepEqual(mod.readBridgeBoot(['electron', fullArg]), expected);
    }
  }
});

test('resolveBoot falls back to sendSync when argv has no valid boot arg, and skips isolated roles', () => {
  let syncCount = 0;
  const fallback = () => { syncCount += 1; return boot('main'); };
  assert.deepEqual(mod.resolveBoot(['electron'], fallback), boot('main'));
  assert.equal(syncCount, 1);

  assert.deepEqual(mod.resolveBoot(['electron', '--ac-bridge-boot=not-base64!!!'], fallback), boot('main'));
  assert.equal(syncCount, 2);

  assert.deepEqual(mod.resolveBoot(['electron', `--ac-bridge-boot=${Buffer.from('{"surface":"bad"}').toString('base64url')}`], fallback), boot('main'));
  assert.equal(syncCount, 3);

  const valid = mod.encodeBridgeBoot({ surface: 'onboarding', platform: 'mac' });
  assert.deepEqual(mod.resolveBoot(['electron', valid], fallback), boot('onboarding', 'mac'));
  assert.equal(syncCount, 3, 'valid argv boot avoids sendSync');

  assert.equal(mod.resolveBoot(['electron', MEDIA_ROLE, valid], fallback), null);
  assert.equal(mod.resolveBoot(['electron', PANEL_ROLE, valid], fallback), null);
  assert.equal(syncCount, 3, 'isolated roles skip both argv boot and sendSync');
});
