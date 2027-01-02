// Starts the avatar renderer with its arguments and waits for its hello, which follows her first frame.
import type { ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type ChildState, failedState, failureReason, rendererExit, stateText } from '../../common/agentd.ts';
import { detailOf, type Failure } from '../../common/c3.ts';
import { launchLook, renderSettings } from '../../common/camera-model.ts';
import type { Config } from '../../common/config.ts';
import { modArgument, packageSettings, storedModSettings } from '../../common/looks.ts';
import { savedAppearance, savedHiddenLayers } from '../../common/placement.ts';
import { captureMode } from '../../common/settings.ts';
import { ChildSupervisor } from '../agentd/supervisor.ts';
import { errorLineFailure } from '../child.ts';
import type { ErrorInput } from '../../common/error-record.ts';
import { recordCrash, recordError } from '../log.ts';
import { bundledRenderer, traits } from '../platform/index.ts';
import type { HostLink } from './link.ts';
import type { ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';
import { codeFault, type Link, memoryCause, nativeErrno } from '../../../../../protocol/errors/fault.ts';

/** Seconds. */
const RENDERER_TIMING = { startup: 180, stop: 4 } as const;
const eventsRuntime = (config: Config) => `${config.agentdStateDir}/events-runtime.json`;

type TableSeat = { side: 'left' | 'right'; window: number };

interface LaunchInput {
  tableSeat?: TableSeat | undefined;
  config: Config;
  /** config.json as read. */
  settings: Record<string, unknown>;
  /** `<support>/state.json` as read; `{}` when there is none. */
  state: Record<string, unknown>;
  character: string;
  parentPid: number;
  socketPath: string;
  captureDir: string;
  /** `--agentic-complex-placement`'s value; null or absent without a remembered placement. */
  placement?: string | null;
  platform: ShellPlatform;
  /** The macOS preview addon's `rendezvous()`; absent without it. */
  previewRendezvous?: string;
  /** The card table's props package file (index.ts propsFile); null or absent without one. */
  props?: string | null;
  /** The folder of the grounds behind her bust's window (index.ts rendererArt); null or absent without one. */
  bustScenes?: string | null;
  /** The folder of the world map's light and the photo filters (index.ts rendererArt); null or absent without one. */
  picture?: string | null;
  /** The folder of the pointer's shapes on her; null leaves the system's pointer. */
  cursors?: string | null;
}

/** The package `character` is drawn from: the model she last wore, else her own. */
function packageWorn(config: Config, state: Record<string, unknown>, character: string): string {
  const look = savedAppearance(state, character);
  return config.worn.find((w) => w.id === look && w.by === character)?.id ?? character;
}

/** The renderer's launch arguments. */
export function rendererArguments(o: LaunchInput): string[] {
  const { config, settings, state, character, platform } = o, shown = packageWorn(config, state, character);
  const args = ['--agentic-complex-window-level', 'status', '--agentic-complex-parent-pid', String(o.parentPid),
    // Only the centre player listens to the companion's behaviour and speech stream.
    ...(o.tableSeat ? ['--agentic-complex-table-seat', o.tableSeat.side, '--agentic-complex-table-window', String(o.tableSeat.window)]
      : ['--agentic-complex-agentd', eventsRuntime(config)]),
    '--agentic-complex-character', shown, '--agentic-complex-host-socket', o.socketPath];
  // Her look and layers are of her own package.
  if (shown === character) {
    const appearance = savedAppearance(state, character);
    if (appearance !== null) args.push('--agentic-complex-appearance', appearance);
    const hidden = savedHiddenLayers(state, character);
    if (hidden !== null && hidden.length > 0) args.push('--agentic-complex-hidden-layers', hidden.join(','));
  }
  const mods = modArgument(packageSettings(storedModSettings(settings, character), character, shown, (id) => config.worn.some((w) => w.id === id)));
  if (mods !== null) args.push('--agentic-complex-mod-settings', mods);
  // She starts on the character's last screen.
  if (o.placement) args.push('--agentic-complex-placement', o.placement);
  if (settings.battery_low_fps === false) args.push('--agentic-complex-battery-low-fps', '0');
  const values = renderSettings(settings, platform);
  args.push('--agentic-complex-look', JSON.stringify({ v: 1, type: 'set_render', ...launchLook(values) }),
    '--agentic-complex-render-fps', String(values.render_fps), '--agentic-complex-speech-expressions', values.speech_expressions ? 'on' : 'off',
    '--agentic-complex-capture-dir', o.captureDir);
  // The renderer excludes itself from capture only when passed 1, until captures.ts tells it otherwise.
  if (traits(platform).rendererExcludesCapture) args.push('--agentic-complex-hide-on-screen-capture', captureMode(settings, platform) === 'always' ? '1' : '0');
  args.push(...(config.characters.find((c) => c.id === character)?.avatarArgs ?? []));
  if (o.props) args.push('--agentic-complex-props', o.props);
  if (o.bustScenes) args.push('--agentic-complex-bust-scenes', o.bustScenes);
  if (o.picture) args.push('--agentic-complex-picture', o.picture);
  if (o.cursors) args.push('--agentic-complex-cursors', o.cursors);
  if (o.previewRendezvous !== undefined) args.push('--agentic-complex-preview-rendezvous', o.previewRendezvous);
  return args;
}

/** `<avatar_app>/Contents/MacOS/<CFBundleExecutable>` from an XML Info.plist; null when it names none. */
function bundleExecutable(avatarApp: string): string | null {
  let plist: string;
  try {
    plist = readFileSync(join(avatarApp, 'Contents/Info.plist'), 'utf8');
  } catch {
    return null;
  }
  const name = /<key>CFBundleExecutable<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1];
  return name === undefined ? null : join(avatarApp, 'Contents/MacOS', name);
}

/** What the supervisor needs of the host link. */
export type RendererLink = Pick<HostLink, 'listening' | 'startFailure' | 'path' | 'on' | 'sendQuit' | 'rendererFailed'
  | 'rendererStarted' | 'rendererStopped'>;

export interface RendererOptions {
  tableSeat?: TableSeat;
  onStatus?: (state: ChildState) => void;
  config: Config;
  reload?: () => Config;
  /** config.json and state.json, read at each launch. */
  settings(): Record<string, unknown>;
  state(): Record<string, unknown>;
  /** The character to launch; empty for none. */
  character(): string;
  /** The character's `--agentic-complex-placement` value at launch (AvatarPlacer.launchPlacement); absent for none. */
  placement?(character: string): string | null;
  link: RendererLink;
  captureDir: string;
  /** Windows has no .app bundle to find the executable in. */
  platform: ShellPlatform;
  /** `LaunchInput.previewRendezvous`, read at each launch. */
  previewRendezvous?(): string | undefined;
  /** `LaunchInput.props`, read at each launch. */
  props?(): string | null;
  /** `LaunchInput.bustScenes`, read at each launch. */
  bustScenes?(): string | null;
  /** `LaunchInput.picture`, read at each launch. */
  picture?(): string | null;
  /** `LaunchInput.cursors`, read at each launch. */
  cursors?(): string | null;
  /** Arguments before the renderer's own: the tests run a Node script with `process.execPath` as the executable. */
  prefix?: string[];
  /** Why she did not start, each time a start fails. */
  onFailed?: (reason: string) => void;
  /** Scales the backoff; tests shorten the backoff with it. */
  timeScale?: number;
  /** Scales the startup deadline alone, for the test that waits it out: a renderer starting slowly under load must not
   *  outlast a deadline the backoff tests shortened. */
  startupTimeScale?: number;
}

/** The `code` and `detail` a state has. */
const causeOf = (s: { code?: string; detail?: string }): Partial<Failure> =>
  ({ ...(s.code !== undefined && { code: s.code }), ...(s.detail !== undefined && { detail: s.detail }) });

export class RendererSupervisor extends ChildSupervisor<RendererOptions> {
  protected readonly name = 'avatar';
  protected readonly grace = RENDERER_TIMING.stop;
  /** The character the running renderer is loading, until its hello. */
  private starting: string | null = null;
  /** The package the running renderer was launched with. */
  private launched = '';
  /** `startup_timeout` once the deadline ended this run. */
  private startupFailure: Failure | null = null;
  private enabled = true;
  /** Set by start: start-up has her launch place, so a show, restart, retry or agentd coming up may launch her. */
  private launchable = false;

  constructor(options: RendererOptions) {
    super(options);
    this.scale = options.timeScale ?? 1;
  }

  protected changed(): void { this.options.onStatus?.(this.current); }

  /** Once start-up has what her launch place needs (the display keys on Windows). */
  override start(agentdComing = false): void {
    this.launchable = true;
    // After a crash the previous event stream's address may still be there. Only then wait for
    // startIfStopped, once the new service runs or did not come up. A clean start draws in parallel.
    if (agentdComing && existsSync(eventsRuntime(this.config))) return;
    this.startChild();
  }

  /** agentd came up, or failed to: launches a renderer that is stopped. */
  startIfStopped(): void {
    if (this.current.kind === 'stopped') this.startChild();
  }

  /** First import launches her before the guide selects her. A package reload still calls restart directly. */
  restartAs(character: string): void {
    if (this.current.kind === 'running' && this.starting === character) return;
    void this.restart();
  }

  /** Hidden avatars own no renderer process. Wait for the previous child before starting again. */
  setEnabled(enabled: boolean): void {
    if (this.enabled === enabled) return;
    this.enabled = enabled;
    if (!enabled) {
      void this.halt('hidden');
      return;
    }
    this.backoff.reset();
    if (this.stopping) void this.stopping.then(() => this.startChild());
    else this.startChild();
  }

  /** After a sent C3 quit she gets the whole grace; SIGTERM would cut her quit path. */
  protected ask(child: ChildProcess, reason: string): void {
    if (!this.options.link.sendQuit(reason)) child.kill('SIGTERM');
  }

  protected override setState(state: ChildState): void {
    if (stateText(this.current) === stateText(state)) return;
    if (state.kind === 'failed') this.options.onFailed?.(state.reason);
    super.setState(state);
  }

  protected startChild(): void {
    if (this.ended || !this.launchable || !this.enabled || this.stopping || this.child) return;
    // A show or crash recovery can follow an import without a restart. Resolve the character and
    // her outfit against the same live roster, including the rendering flags agentd reported.
    const character = this.options.character(), { characters, worn } = this.options.config;
    const config = { ...this.config, characters, worn };
    // A text-only character, or none, has nothing to show; stopped hides the loading panel without an error.
    if (character === '' || characters.find((c) => c.id === character)?.renderEnabled === false) {
      // A load failure can also leave no launchable character. Do not call that an empty library.
      if (character) this.log('avatar idle=text');
      else if (!characters.length && !config.warnings.length) this.log('avatar idle=empty');
      return this.setState({ kind: 'stopped' });
    }
    const link = this.options.link;
    if (!link.listening) return this.setState(failedState(link.startFailure ?? { code: 'link_start_failed' }, 'link_start_failed'));
    const { executable, missing } = config.avatarExecutable !== null ? { executable: config.avatarExecutable, missing: '' }
      : bundledRenderer(() => bundleExecutable(config.avatarApp), this.options.platform);
    if (executable === null) return this.setState({ kind: 'failed', reason: missing, code: 'load_failed', detail: missing });
    const state = this.options.state();
    this.launched = packageWorn(config, state, character);
    this.startupFailure = null;
    const args = rendererArguments({ config, settings: this.options.settings(), state, character,
      parentPid: process.pid, socketPath: link.path, captureDir: this.options.captureDir,
      placement: this.options.placement?.(character), platform: this.options.platform, tableSeat: this.options.tableSeat,
      previewRendezvous: this.options.previewRendezvous?.(), props: this.options.props?.(), bustScenes: this.options.bustScenes?.(),
      picture: this.options.picture?.(), cursors: this.options.cursors?.() });
    const child = this.launch(executable, [...this.options.prefix ?? [], ...args]);
    if (child === null) return;
    this.starting = character;
    const unheard = link.on((e) => { if (e.kind === 'hello' && e.hello.pid === child.pid) this.starting = null; });
    link.rendererStarted();
    child.once('exit', () => {
      unheard();
      link.rendererStopped();
    });
    this.setState({ kind: 'running' });
    this.after(RENDERER_TIMING.startup * (this.options.startupTimeScale ?? 1) / this.scale, () => {
      if (child !== this.child || !this.starting) return;
      // Its exit goes through the backoff with this failure, as a crash does.
      this.run.asked = 'startup_timeout';
      const failure = this.startupFailure = { code: 'startup_timeout', detail: `no hello within ${RENDERER_TIMING.startup} s` };
      recordError(this.config.supportDir, { component: 'host', code: 'startup_failed', message: 'renderer startup_timeout', detail: failure.detail, stage: 'hello',
        fault: codeFault(failure.code) });
      child.kill('SIGKILL');
      link.rendererFailed(character, failure);
      this.setState(failedState(failure));
    });
  }

  protected override explains(found: string, how: string): boolean {
    return how !== 'status=0' && found.startsWith('error:');
  }

  protected exited(code: number | null, signal: NodeJS.Signals | null, message: string, cause: string | null,
    where: () => Promise<Link | null>): ChildState {
    const crash = this.run.asked === null && message !== 'status=0';
    const told = cause !== null ? errorLineFailure(cause) : null;
    if (crash) {
      const short = memoryCause(cause ?? '');
      const record: ErrorInput = { component: 'host', code: 'host_exit', message, ...(cause !== null && { detail: cause }), exit: signal ?? code ?? undefined,
        ...this.gone, fault: { ...(told && codeFault(told.code)), ...(short !== null ? { cause: short } : !told && { cause: 'crashed' as const }), ...nativeErrno(cause ?? '') } };
      if (told) recordError(this.config.supportDir, record);
      else recordCrash(this.config.supportDir, record, where());
    }
    // Its own `error: <code>: <detail>`, else the deadline's failure, else the line as the detail of the status's code.
    const failure: Partial<Failure> = told ?? this.startupFailure
      ?? (cause !== null ? causeOf({ detail: detailOf(cause.replace(/^error:\s*/, '')) }) : {});
    const next = rendererExit(code, signal, this.backoff, failure);
    if (crash && (next.kind === 'failed' || next.kind === 'backoff')) {
      this.options.link.rendererFailed(this.launched, { code: next.code ?? 'host_exit', ...causeOf({ detail: next.detail }) });
      // A failed state tells the user itself.
      if (this.starting && told !== null && next.kind === 'backoff') this.options.onFailed?.(failureReason(told.code, 'load_failed'));
    }
    return next;
  }
}
