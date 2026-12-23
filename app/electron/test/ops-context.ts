// The OpsContext the op tests start from.
import { join } from 'node:path';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { silentSource } from '../src/common/push.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { ProcessHistory } from '../src/main/ops/supervisor.ts';

/** agentd and the renderer running, and `over`. */
export const supervisor = (over: Partial<NonNullable<OpsContext['supervisor']>> = {}): NonNullable<OpsContext['supervisor']> => ({
  state: () => ({ kind: 'running' }), pid: () => 1, restart: () => {}, restartSoon: () => {}, avatar: () => ({ kind: 'running' }), restartAvatar: () => {},
  avatarPid: () => undefined, whileStopped: (work) => work(), resetLocalData: async () => ({ last: '{}', status: 0, stderr: '' }), ...over });

/** What a saved setting does to the running shell: nothing but `over`. */
export const saved = (over: Partial<OpsContext['saved']> = {}): OpsContext['saved'] => ({ fps: () => {}, hotkey: () => {}, touch: () => {}, renderLive: () => {},
  appearance: () => {}, weather: () => {}, language: () => {}, soundOutput: () => {}, ...over });

/** The main window on macOS over `dir`/config.json, with nothing behind it: no agentd, store, supervisor or library; confirms
 *  say yes, pickers and saves cancel, the shell, clipboard and log take everything. */
export function opsContext(dir: string, extra: Partial<OpsContext> = {}): OpsContext {
  return {
    platform: 'mac', feedSource: null, components: () => [], processHistory: new ProcessHistory(),
    surface: 'main', routes, config: { path: join(dir, 'config.json'), supportDir: dir, devResources: null, agentdStateDir: join(dir, 'agentd') }, agentd: null,
    diag: null, supervisor: null, library: null, confirm: async () => true,
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} },
    clipboard: { writeText: () => {} },
    dialog: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => false },
    app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource, log: () => {}, setAvatarHidden: () => {},
    glassSupported: true, voicePids: async () => null, dockOpen: () => false, reducedMotion: () => false, saved: saved(), uiLanguage: () => 'zh-Hans',
    settingsChanged: () => {}, unregisteredHotkeys: () => ({}), hotkeyRefusalCodes: () => ({}),
    runtime: { events: silentSource } as OpsContext['runtime'], mocapLive: {} as OpsContext['mocapLive'],
    openOnboarding: () => {}, endOnboarding: () => {}, quit: () => {}, openMain: () => {},
    ...extra,
  };
}
