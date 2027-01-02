// What the op handlers reach outside themselves; null or absent parts are what this system, build or launch option does without.
import type { FilePurpose, FolderPurpose } from './files.ts';
import type { ChildState } from '../../common/agentd.ts';
import type { Roster } from '../roster.ts';
import type { Surface } from '../../common/bridge.ts';
import type { Failure } from '../../common/c3.ts';
import type { HotkeyRule } from '../../common/settings.ts';
import type { OpAnswer, OpArgs, OpName } from '../../common/op-types.ts';
import type { EventSource, PageSession } from '../../common/page.ts';
import type { Installs } from '../../common/start-installs.ts';
import type { ImportProgress } from '../../common/import-state.ts';
import type { Dances } from '../dances.ts';
import type { Route } from '../../common/routes.ts';
import type { ServiceView, VoicePids } from '../../common/runtime.ts';
import type { LookResult, LookTarget } from '../../common/screen-context.ts';
import type { WatchWindow } from '../../../../../protocol/ui-bridge/desktop.mts';
import type { AgentdClient } from '../agentd/client.ts';
import type { ConfigPaths } from '../../common/config.ts';
import type { ComponentInUse } from '../components.ts';
import type { ServiceActionResult } from '../services/supervisor.ts';
import type { GrantGuide } from '../grant/guide.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import type { CharacterSwitch } from '../../common/switch.ts';
import type { Updater } from '../updater.ts';
import type { AvatarPlacer } from '../placement/controller.ts';
import type { PreviewController } from '../preview/controller.ts';
import type { AvatarLooks } from '../renderer/looks.ts';
import type { MocapLive } from '../stream/mocap.ts';
import type { AvatarHost } from './avatar.ts';
import type { LookThumbs } from '../renderer/look-thumbs.ts';
import type { ComputerUseHost } from './computer-use.ts';
import type { Commands } from './jump.ts';
import type { ProcessHistory } from './supervisor.ts';
import type { Reports } from '../reports.ts';
import type { UiLanguage } from '../../../../../protocol/i18n/language.mts';
import type { ServiceId, ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

/** A tool's last stdout line that is not progress, its exit status (-1 when a signal ended it) and the end of its stderr (of a reset only when that is not 0). */
export interface ToolResult { last: string; status: number; stderr: string }
/** Handlers by op name, each given and answering what the page's bridge type says. The arguments still come from a page: what names a
 *  file, a path or a setting is checked where it is used. */
export type PageOps = { [N in OpName]?: (args: OpArgs<N>, page: PageSession) => OpAnswer<N> | Promise<OpAnswer<N>> };

export interface OpsContext {
  surface: Surface;
  platform: ShellPlatform;
  /** The system draws window glass (common/appearance.ts glassSupported). */
  glassSupported: boolean;
  routes: Route[];
  config: {
    path: string;
    supportDir: string;
    /** loadConfig's. */
    paths?: ConfigPaths;
    /** agentd's `--state-dir` (config.ts `agentdStateDir`). */
    agentdStateDir: string;
  };
  agentd: AgentdClient;
  /** `GET /feed`, followed while the app runs. */
  feedSource: EventSource;
  /** `GET /diag/stream`, connected while a page subscribes. */
  diag: EventSource;
  /** The components agentd last launched with (components.ts Composition `inUse`). */
  components: () => ComponentInUse[] | null;
  /** The component downloads (common/start-installs.ts). */
  installs: Installs;
  /** `avatar` is the renderer's state. `restart` and `restartSoon`: supervisor.ts coalescedRestart's. `whileStopped` and `resetLocalData`: AgentdSupervisor's. */
  supervisor: {
    state(): ChildState; pid(): number | undefined; restart(): void; restartSoon(what: string[], now?: boolean): void; avatar(): ChildState; restartAvatar(): void;
    avatarPid(): number | undefined; whileStopped<T>(work: () => Promise<T>): Promise<T>; resetLocalData(): Promise<ToolResult>;
  };
  /** The `services` supervisors (services/supervisor.ts). */
  services: {
    view(id: ServiceId): ServiceView;
    start(id: ServiceId): Promise<ServiceActionResult>;
    stop(id: ServiceId): Promise<ServiceActionResult>;
    restart(id: ServiceId): Promise<ServiceActionResult>;
    /** config.json has a new record for `id`: its process restarts with config.json read again, and agentd takes a voice's,
     *  which the answer waits for, or restarts. */
    saved(id: ServiceId): Promise<void> | void;
  };
  /** The renderer over C3. */
  avatar: AvatarHost;
  /** Hides or shows her for the user. */
  setAvatarHidden(hidden: boolean): void;
  /** The pictures of the current character's looks (renderer/look-thumbs.ts). */
  lookThumbs: Pick<LookThumbs, 'urls'> & { events: EventSource };
  /** agentd's local voice engine's pids, read from `/diag/state` at each call. */
  voicePids(): Promise<VoicePids | null>;
  /** The shell's ProcessHistory, one for every surface. */
  processHistory: ProcessHistory;
  /** Her appearance, weapon and mod settings. */
  looks: Pick<AvatarLooks, 'setAppearance' | 'setWeapon' | 'modSettings' | 'saveModSettings' | 'putOn'>;
  /** The character switch, its hold and the import under way; one for every surface. */
  switcher: Pick<CharacterSwitch, 'taken' | 'current' | 'hold' | 'switchOutcome' | 'prepare' | 'reload' | 'imports'> &
    Partial<Pick<CharacterSwitch, 'emptied'>>;
  /** The songs every character shares; null without a library. */
  dances?: Pick<Dances, keyof Dances> | null;
  /** Whether another program and not the user had her dance the play `playId`. */
  programDance?(playId: string): boolean;
  /** A dance has another look of its own, or none any more. */
  danceLookChanged?(): void;
  /** Refresh the desktop strip's previous and next buttons. */
  queueChanged?(): void;
  /** Shows a short line in her bubble (or system notification when hidden/full-screen). */
  notice?(text: string, receipt?: boolean): void;
  /** Where she stands on the desktop. */
  placement: Pick<AvatarPlacer, 'setScale' | 'setGround' | 'keepClearOfMain'>;
  /** The character page's live preview. */
  preview?: Pick<PreviewController, keyof PreviewController> | null;
  /** Real-time screen/window capture sources and C3 `live_pose` streaming for live mocap imitation. */
  mocapLive: Pick<MocapLive, 'listSources' | 'start' | 'frame' | 'stop' | 'sendLivePose' | 'setActive' | 'setHeld'>;
  /** The C12 platform helper (`HelperSupervisor.request`): `helper_exited` while none runs. */
  helper: HelperPort;
  /** The files dropped on her by their card handles (DropHandover.dropped). */
  dropped: ReadonlyMap<string, string>;
  /** The programs `open.runInTerminal` runs; absent runs them for real. */
  commands?: Commands;
  /** The character library and agentd's tools. */
  library: {
    /** config.json `character_catalog`; null without a library. */
    catalog: string | null;
    /** The character agentd was started with; empty for none. */
    launched: string;
    /** The command that installs session hooks; empty when config.json did not load. */
    hookCommand: string;
    /** Runs `<python> <agentd_dir>/<script> <args>` in the agentd directory; `progress` gets each progress line as it comes;
     *  `signal` stops it. */
    runTool(script: string, args: string[], progress?: (p: ImportProgress) => void, signal?: AbortSignal): Promise<ToolResult>;
    /** What agentd says of its characters. */
    roster: Roster;
    /** The library's characters changed: reads again the roster the renderer launches from. */
    rosterChanged(): void;
    /** Why the renderer did not load `id` from the package file `pkg` (UnloadablePackages.of). */
    unloadable(id: string, pkg: string): Failure | null;
  };
  /** Asks the user natively; true to go on. */
  confirm(text: string): Promise<boolean>;
  shell: {
    openExternal(url: string): Promise<void>;
    /** Resolves to an error message, empty on success (Electron's `shell.openPath`). */
    openPath(path: string): Promise<string>;
    showItemInFolder(path: string): void;
  };
  clipboard: { writeText(text: string): void };
  dialog: {
    /** The chosen path, or null when cancelled. */
    pickFile(purpose: FilePurpose): Promise<string | null>;
    pickFolder(purpose: FolderPurpose): Promise<string | null>;
    /** false when cancelled. */
    saveFile(data: Buffer, suggestedName: string): Promise<boolean>;
  };
  /** `buildGit` for `app.info`; absent is empty. `updateChannel`: 更新渠道 never saved, the channel the build was packed with;
   *  null when it runs from the repository, absent is stable. */
  app: { version: string; os: string; buildGit?: string; build?: string; updateChannel?: 'stable' | 'beta' | null };
  /** The system login item; null on an instance that must not touch it. */
  loginItem: { enabled(): boolean | null; set(on: boolean): void };
  desktopShortcut?: (enabled?: boolean) => boolean;
  /** A saved setting the running shell takes at once (`fpsSettingsSaved`, `hotkeySaved`, `touchSettingsSaved`,
   *  `renderLiveSaved`: renderer/saved.ts; `appearance`: the 外观 rows onto the main window;
   *  `language`: 界面语言 onto the menus and every page). */
  saved: { fps(): void; hotkey(key: string, name: string): void; touch(): void; renderLive(keys: string[]): void; appearance(): void;
    language(): void; soundOutput(): void };
  /** The display language config.json's `ui_language` resolves to now. */
  uiLanguage(): UiLanguage;
  /** Native changes to saved settings (`settings.onChange`). */
  settingsChanges: EventSource;
  /** Tells `settingsChanges` which config keys a save wrote. */
  settingsChanged(keys: string[]): void;
  /** `app.runtime`'s wire and `app.onRuntime`'s source. */
  runtime: { snapshot(): OpAnswer<'app.runtime'>; events: EventSource };
  look?: (() => Promise<LookResult>) | null;
  lookTarget?: (() => Promise<LookTarget>) | null;
  watchWindows?: (() => Promise<WatchWindow[] | null>) | null;
  computerUse?: ComputerUseHost | null;
  /** 拖进系统设置 (src/main/grant/guide.ts). */
  grantGuide?: Pick<GrantGuide, 'begin' | 'drops'> | null;
  /** Opens the first-run guide's window or brings it front. */
  openOnboarding(): void;
  quit(): void;
  /** Absent where this run checks for no updates. */
  updater?: Pick<Updater, 'check' | 'download' | 'install'>;
  /** Closes the guide's window; one that was `completed` opens 主页 and has her greet. */
  endOnboarding(completed: boolean): void;
  /** Opens the main window at a hash route without `#` and brings it front.
   *  `activate: false` is the agent's entry: shown without taking the focus, and a focused main window keeps its page. */
  openMain(route: string, activate?: boolean): void;
  reports: Pick<Reports, 'view' | 'told' | 'clear'>;
  /** The desktop panels' 快速输入 (`app.openQuickInput`). */
  openQuickInput(): void;
  log(line: string): void;
  /** The hot keys the system refused or that are no hot key, by config.json key. */
  unregisteredHotkeys(): Record<string, string>;
  /** The helper's error code for a refused hot key, by config.json key. */
  hotkeyRefusalCodes(): Record<string, string>;
  /** Records the next hot key pressed in the calling window, or cancels an active recording when `rule` is null. */
  recordHotkey?: ((rule: HotkeyRule | null, page?: PageSession) => Promise<string | null>) | null;
}
