// The OpsContext the op tests start from.
import { join } from 'node:path';
import routes from '../../../protocol/ui-bridge/routes.json' with { type: 'json' };
import { ImportTracker } from '../src/common/import-state.ts';
import { silentSource } from '../src/common/push.ts';
import type { OpsContext } from '../src/main/ops/context.ts';
import { ProcessHistory } from '../src/main/ops/supervisor.ts';
import { Roster } from '../src/main/roster.ts';

/** agentd and the renderer running, and `over`. */
export const supervisor = (over: Partial<OpsContext['supervisor']> = {}): OpsContext['supervisor'] => ({
  state: () => ({ kind: 'running' }), pid: () => 1, restart: () => {}, restartSoon: () => {}, avatar: () => ({ kind: 'running' }), restartAvatar: () => {},
  avatarPid: () => undefined, whileStopped: (work) => work(), resetLocalData: async () => ({ last: '{}', status: 0, stderr: '' }), ...over });

/** What a saved setting does to the running shell: nothing but `over`. */
export const saved = (over: Partial<OpsContext['saved']> = {}): OpsContext['saved'] => ({ fps: () => {}, hotkey: () => {}, touch: () => {}, renderLive: () => {},
  appearance: () => {}, language: () => {}, soundOutput: () => {}, ...over });

/** The main window on macOS over `dir`/config.json: agentd answers 200 with nothing in it, no renderer is linked, no service runs and
 *  there is no library; confirms say yes, pickers and saves cancel, everything else takes what it is given. */
export function opsContext(dir: string, extra: Partial<OpsContext> = {}): OpsContext {
  return {
    platform: 'mac', feedSource: silentSource, components: () => [], processHistory: new ProcessHistory(),
    surface: 'main', routes, config: { path: join(dir, 'config.json'), supportDir: dir, agentdStateDir: join(dir, 'agentd') },
    agentd: { runtimePath: join(dir, 'agentd', 'ui-runtime.json'), request: async () => ({ status: 200, body: Buffer.from('{}') }),
      json: async () => ({ status: 200, body: {} }) } as unknown as OpsContext['agentd'],
    diag: silentSource, supervisor: supervisor(), confirm: async () => true,
    library: { catalog: null, launched: '', hookCommand: '', runTool: async () => { throw new Error('no tools'); },
      roster: new Roster({ json: async () => ({ status: 200, body: { character: null, characters: [] } }) }), rosterChanged: () => {}, unloadable: () => null },
    installs: { chosen: () => {} } as unknown as OpsContext['installs'],
    services: { view: () => ({ mode: 'off', state: null, pid: null, detail: null, reachable: null }), start: async () => ({ ok: true }),
      stop: async () => ({ ok: true }), restart: async () => ({ ok: true }), saved: () => {} },
    avatar: { hello: null, hidden: false, currentCharacter: null, currentAppearance: null, appearances: [], layers: [], hiddenLayers: [], livePlays: [],
      on: () => () => {} } as unknown as OpsContext['avatar'],
    lookThumbs: { urls: () => ({}), events: silentSource }, looks: { modSettings: () => null } as unknown as OpsContext['looks'],
    switcher: { taken: false, current: null, imports: new ImportTracker(), reload: async () => {}, prepare: () => {}, switchOutcome: async () => ({ kind: 'noAvatar' }),
      hold: (body) => body(async () => ({ kind: 'noAvatar' })) },
    placement: {} as OpsContext['placement'], helper: { request: async () => ({ ok: false, error: { code: 'helper_exited', message: 'no helper' } }) },
    dropped: new Map(), openQuickInput: () => {}, reports: { view: () => ({ available: true, due: false, sent: [] }), told: () => {}, clear: () => {} },
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} },
    clipboard: { writeText: () => {} },
    dialog: { pickFile: async () => null, pickFolder: async () => null, saveFile: async () => false },
    app: { version: '0', os: 'test' }, loginItem: { enabled: () => null, set: () => {} }, settingsChanges: silentSource, log: () => {}, setAvatarHidden: () => {},
    glassSupported: true, voicePids: async () => null, saved: saved(), uiLanguage: () => 'zh-Hans',
    settingsChanged: () => {}, unregisteredHotkeys: () => ({}), hotkeyRefusalCodes: () => ({}),
    runtime: { events: silentSource } as OpsContext['runtime'], mocapLive: {} as OpsContext['mocapLive'],
    openOnboarding: () => {}, endOnboarding: () => {}, quit: () => {}, openMain: () => {},
    ...extra,
  };
}
