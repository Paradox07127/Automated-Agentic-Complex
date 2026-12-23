// What the op handlers reach outside themselves. index.ts fills it from Electron; the tests from fakes.
import type { ChildState } from '../../common/agentd.ts';
import type { Handler, Surface } from '../../common/bridge.ts';
import type { Failure } from '../../common/c3.ts';
import type { Part } from '../../common/capture.ts';
import type { EventSource, PageSession } from '../../common/page.ts';
import type { ImportProgress } from '../../common/import-state.ts';
import type { MmdSync } from '../../common/mmd-sync.ts';
import type { Route } from '../../common/routes.ts';
import type { ServiceView, VoicePids } from '../../common/runtime.ts';
import type { LookResult, LookTarget } from '../../common/screen-context.ts';
import type { AgentdClient } from '../agentd/client.ts';
import type { AgentStore } from '../agentd/store.ts';
import type { ComponentInUse } from '../components.ts';
import type { ServiceActionResult } from '../services/supervisor.ts';
import type { GrantGuide } from '../grant/guide.ts';
import type { HelperPort } from '../../common/push-to-talk.ts';
import type { CharacterHold, CharacterSwitch } from '../../common/switch.ts';
import type { TurnMarks } from '../../common/turn-marks.ts';
import type { AvatarHost, AvatarPlacement, LooksHost } from './avatar.ts';
import type { LivePosePayload } from '../renderer/link.ts';
import type { LookThumbs } from '../renderer/look-thumbs.ts';
import type { ComputerUseHost } from './computer-use.ts';
import type { Commands } from './jump.ts';
import type { PreviewHost } from './preview.ts';
import type { ProcessHistory } from './supervisor.ts';
import type { UiLanguage } from '../../../../../protocol/i18n/language.mts';
import type { ServiceId, ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';

export type Op = Handler<PageSession>;
/** A tool's last stdout line that is not progress, its exit status and, when that is not 0, the end of its stderr. */
export interface ToolResult { last: string; status: number; stderr: string }
export type Ops = Record<string, Op>;

export interface OpsContext {
  surface: Surface;
  /** The settings defaults and save effects that differ by platform. */
  platform: ShellPlatform;
  /** The system draws window glass (common/appearance.ts glassSupported); absent is true. */
  glassSupported?: boolean;
  /** protocol/ui-bridge/routes.json. */
  routes: Route[];
  config: {
    path: string;
    /** null when config.json did not load. */
    supportDir: string | null;
    devResources: string | null;
    /** agentd's `--state-dir` (config.ts `agentdStateDir`); null or absent when config.json did not load. */
    agentdStateDir?: string | null;
  };
  /** null when config.json did not load. */
  agentd: AgentdClient | null;
  /** `GET /feed`, followed while the app runs. */
  store: AgentStore | null;
  feedSource: EventSource | null;
  /** `GET /diag/stream`, connected while a page subscribes. */
  diag: EventSource | null;
  /** The components agentd last launched with (components.ts Composition `inUse`). */
  components: () => ComponentInUse[];
  /** `avatar` is the renderer's state; `restartAvatar` and `avatarPid` are there once the renderer is supervised.
   *  `restart` and `restartSoon`: supervisor.ts coalescedRestart's. `whileStopped` and `resetLocalData`: AgentdSupervisor's. */
  supervisor: {
    state(): ChildState; pid(): number | undefined; restart(): void; restartSoon(): void; avatar(): ChildState; restartAvatar?(): void;
    avatarPid?(): number | undefined; whileStopped?<T>(work: () => Promise<T>): Promise<T>; resetLocalData?(): Promise<ToolResult>;
  } | null;
  /** The `services` supervisors (services/supervisor.ts); null or absent when config.json did not load. */
  services?: {
    view(id: ServiceId): ServiceView;
    start(id: ServiceId): Promise<ServiceActionResult>;
    stop(id: ServiceId): Promise<ServiceActionResult>;
    restart(id: ServiceId): Promise<ServiceActionResult>;
    /** config.json has a new record for `id`: its process and agentd restart with config.json read again. */
    saved(id: ServiceId): void;
  } | null;
  /** The renderer over C3; null or absent without one. */
  avatar?: AvatarHost | null;
  /** The pictures of the current character's looks (renderer/look-thumbs.ts); absent without a renderer link. */
  lookThumbs?: (Pick<LookThumbs, 'urls'> & { events: EventSource }) | null;
  /** A process's user + system CPU seconds, null when unreadable; null or absent leaves `cpuPercent` 0. */
  cpuSeconds?: ((pid: number) => number | null) | null;
  /** agentd's local voice engine's pids, read from `/diag/state` at each call; null or absent when unknown. */
  voicePids?: (() => Promise<VoicePids | null>) | null;
  /** The shell's ProcessHistory, one for every surface. */
  processHistory: ProcessHistory;
  /** Her appearance, layers, action switches and mod settings; null or absent without a renderer link. */
  looks?: LooksHost | null;
  /** The character switch and its package reservation; null or absent without a renderer link. */
  switcher?: Pick<CharacterSwitch, 'busy' | 'held' | 'current' | 'hold' | 'switchOutcome'> &
    Partial<Pick<CharacterSwitch, 'emptied'>> | null;
  /** The shared MMD library's bake into the current character and its `sync` events; null or absent without a library. */
  mmdSync?: { sync: MmdSync; events: EventSource } | null;
  /** Where she stands on the desktop; null or absent without a renderer link. */
  placement?: AvatarPlacement | null;
  /** The character page's live preview; null or absent where there is none (Windows). */
  preview?: PreviewHost | null;
  /** Real-time screen/window capture sources and C3 `live_pose` streaming for live mocap imitation. */
  mocapLive?: {
    listSources(): Promise<{ id: string; name: string; kind: 'screen' | 'window'; thumbnailDataUrl: string }[]>;
    start(stream: string, id: string): Promise<void>;
    frame(stream: string, part: Part): Promise<{ jpeg: Uint8Array; dt: number; at: number }>;
    /** The whole of the picture taken last, a JPEG. */
    preview(stream: string): Promise<Uint8Array>;
    stop(stream: string): void;
    sendLivePose(pose: LivePosePayload): boolean;
    setActive(active: boolean): void;
  } | null;
  /** The C12 platform helper (`HelperSupervisor.request`): `helper_exited` while none runs; null or absent without one. */
  helper?: HelperPort | null;
  /** The files dropped on her by their card handles (DropHandover.dropped); null or absent for none. */
  dropped?: ReadonlyMap<string, string> | null;
  /** The T1 marks of the main window's conversation messages; null or
   *  absent for none. */
  turnMarks?: Pick<TurnMarks, 'acceptedBody'> | null;
  /** Her hover buttons are open (DesktopAssembly.dockShown); absent is false. */
  dockOpen?(): boolean;
  /** The system asks for less motion; absent is false. */
  reducedMotion?(): boolean;
  /** The programs session jumps and `open.runInTerminal` run; absent runs them for real. */
  commands?: Commands;
  /** The character library and agentd's tools; null when config.json did not load. */
  library: {
    /** config.json `character_catalog`; null without a library. */
    catalog: string | null;
    /** The character agentd was started with; empty for none. */
    launched: string;
    /** The configured character's name, for the onboarding guide. */
    characterName: string;
    /** The command that installs session hooks. */
    hookCommand: string;
    /** Runs `<python> <agentd_dir>/<script> <args>` in the agentd directory; `progress` gets each progress line as it comes;
     *  `signal` stops it. */
    runTool(script: string, args: string[], progress?: (p: ImportProgress) => void, signal?: AbortSignal): Promise<ToolResult>;
    /** The library's characters changed: reads again the roster the renderer launches from. */
    rosterChanged(): void;
    /** Starts a deliberately empty runtime as the chosen, revalidated role. Null for an ordinary switch. */
    recoverRole?(id: string, repaired?: boolean, hold?: CharacterHold): Promise<{ ok: true } | { ok: false; stage: 'prepare' | 'avatar'; reason: string } | null>;
    /** Why the renderer did not load `id` from the package file `pkg` (UnloadablePackages.of); absent without a renderer. */
    unloadable?(id: string, pkg: string): Failure | null;
  } | null;
  /** Asks the user natively; true to go on. `signal` closes the dialog as a cancel. */
  confirm(text: string, signal?: AbortSignal): Promise<boolean>;
  /** Whether the user's own click or key on `page`'s desktop panel was recent enough to stand for a workspace_write
   *  confirm (DesktopAssembly.gestured). */
  gestured?(page: PageSession): boolean;
  shell: {
    openExternal(url: string): Promise<void>;
    /** Resolves to an error message, empty on success (Electron's `shell.openPath`). */
    openPath(path: string): Promise<string>;
    showItemInFolder(path: string): void;
  };
  clipboard: { writeText(text: string): void };
  dialog: {
    /** The chosen path, or null when cancelled. */
    pickFile(purpose: string): Promise<string | null>;
    pickFolder(purpose: string): Promise<string | null>;
    /** false when cancelled. */
    saveFile(data: Buffer, suggestedName: string): Promise<boolean>;
  };
  /** `buildGit` for `app.info`; absent is empty. `updateChannel`: 更新渠道 never saved, the channel the build was packed with;
   *  absent is stable. */
  app: { version: string; os: string; buildGit?: string; build?: string; updateChannel?: 'stable' | 'beta' };
  /** The system login item; null on an instance that must not touch it. */
  loginItem: { enabled(): boolean | null; set(on: boolean): void };
  desktopShortcut?: (enabled?: boolean) => boolean;
  /** A saved setting the running shell takes at once (`fpsSettingsSaved`, `hotkeySaved`, `touchSettingsSaved`,
   *  `renderLiveSaved`: renderer/saved.ts; `appearance`: the 外观 rows onto the main window; `weather`: renderer/weather.ts;
   *  `language`: 界面语言 onto the menus and every page); absent without one. */
  saved?: { fps(): void; hotkey(key: string, name: string): void; touch?(): void; renderLive?(keys: string[]): void; appearance?(): void;
    weather?(): void; language?(): void } | null;
  /** The display language config.json's `ui_language` resolves to now; absent is zh-Hans. */
  uiLanguage?(): UiLanguage;
  /** Native changes to saved settings (`settings.onChange`). */
  settingsChanges: EventSource;
  /** Tells `settingsChanges` which config keys a save wrote; absent tells no one. */
  settingsChanged?: ((keys: string[]) => void) | null;
  /** `app.runtime`'s wire and `app.onRuntime`'s source; null or absent leaves both unimplemented. */
  runtime?: { snapshot(): unknown; events: EventSource } | null;
  /** `app.look`: ContextCapturer.look for a page; null or absent without the capturer. */
  look?: (() => Promise<LookResult>) | null;
  /** `app.lookTarget`: ContextCapturer.lookTarget; null or absent without the capturer. */
  lookTarget?: (() => Promise<LookTarget>) | null;
  /** The computer control host; null or absent leaves `computerUse.*` unimplemented. */
  computerUse?: ComputerUseHost | null;
  /** 拖进系统设置 (src/main/grant/guide.ts); null or absent leaves `permissions.guide` unimplemented. */
  grantGuide?: Pick<GrantGuide, 'begin' | 'drops'> | null;
  /** Opens the first-run guide's window or brings it front; null or absent leaves `open_onboarding` unimplemented. */
  openOnboarding?: (() => void) | null;
  /** Quits the app (`app.action('quit')`); null or absent leaves it unimplemented. */
  quit?: (() => void) | null;
  /** Opens the 调整镜头 overlay on the desktop character, false when she is not shown or has no free camera; null or absent leaves `adjust_camera` unimplemented. */
  adjustCamera?: (() => boolean) | null;
  /** 检查更新 (`app.action('check_updates')`); absent where this run checks for no updates. */
  checkUpdates?: () => void;
  /** Closes the guide's window and opens the main window at `destination`'s route, when it has one (onboarding/window.ts). */
  endOnboarding?: ((destination: 'home' | 'talk' | null) => void) | null;
  /** Opens the main window at a hash route without `#` and brings it front; null or absent without one.
   *  `activate: false` is the agent's entry: shown without taking the focus, and a focused main window keeps its page. */
  openMain?: ((route: string, activate?: boolean) => void) | null;
  /** The desktop panels' 快速输入 (`app.openQuickInput`); null when config.json did not load. */
  openQuickInput?: (() => void) | null;
  /** Her greeting on the desktop when the guide completes toward `destination` (onboarding/window.ts greetOnDesktop); null
   *  without her link or agentd. */
  greet?: ((destination: 'home' | 'talk' | null) => void) | null;
  log(line: string): void;
  /** The hot keys the system refused or that are no hot key, by config.json key; absent is
   *  none. */
  unregisteredHotkeys?: (() => Record<string, string>) | null;
  /** The helper's error code for a refused hot key, by config.json key; absent is none known. */
  hotkeyRefusalCodes?: (() => Record<string, string>) | null;
  /** Records the next hot key pressed in the calling window (true allows right Option alone); null or
   *  absent leaves `settings.recordHotkey` unimplemented. */
  recordHotkey?: ((rightOption: boolean, page?: PageSession) => Promise<string | null>) | null;
}
