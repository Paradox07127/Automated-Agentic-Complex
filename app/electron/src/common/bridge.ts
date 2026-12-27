// The main process side of `window.agenticComplex`: op names and surfaces from protocol/ui-bridge/ops.json.
import { BRIDGE_OPS, opsOfKind, opsOn, type Surface, SURFACE_CAPABILITIES } from '../../../../protocol/ui-bridge/ops.mts';
import helper from '../../../../protocol/C12-platform-helper/ops.json' with { type: 'json' };
import { ORIGIN } from './ui.ts';
import type { UiLanguage } from '../../../../protocol/i18n/language.mts';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

export type { Surface };

/** protocol.ts `BridgeError`. */
export interface BridgeError { code: string; detail: string }

export type Reply = { ok: true; value: unknown } | { ok: false; error: BridgeError };

export interface Kinds { watch: string[]; sync: string[]; stream: string[] }

/** What the preload hands the shim: the page's surface, the platform, its capability bits and every bridge member. */
export interface Boot {
  surface: Surface;
  platform: ShellPlatform;
  capabilities: Record<string, boolean>;
  ops: string[];
  kinds: Kinds;
  /** The display language now; LANGUAGE_CHANNEL brings changes. */
  language: UiLanguage;
}

/** The frame that sent a message. */
interface Sender { mainFrame: boolean; origin: string }

/** The first macOS whose helper records and recognizes speech. */
export const VOICE_INPUT_SINCE = helper.ops['mic.start'].macos_since;

/** The `host:…` bits follow the renderer, voice input and computer control available for this launch.
 *  `desktopShortcut` is whether `settings.desktopShortcut` answers other than null; it holds for the whole launch. */
export function boot(surface: Surface, platform: ShellPlatform, host: { avatar: boolean; voice: boolean; control: boolean }, language: UiLanguage, desktopShortcut: boolean): Boot {
  const available: Record<string, boolean> = { 'host:avatar': host.avatar, 'host:voice': host.voice, 'host:control': host.control };
  const bits = Object.fromEntries(Object.entries(SURFACE_CAPABILITIES[surface])
    .map(([name, v]) => [name, typeof v === 'string' ? available[v] === true : v]));
  if (platform === 'windows') {
    // Windows's open panel takes files or a folder, not both (platform/index.ts filesOrFolderProperties).
    bits.filesOrFolderPicker = false;
  }
  bits.desktopShortcut = desktopShortcut;
  return { surface, platform, capabilities: bits, ops: [...BRIDGE_OPS],
    kinds: { watch: opsOfKind('watch'), sync: opsOfKind('sync'), stream: opsOfKind('stream') }, language };
}

const allowed: Record<Surface, ReadonlySet<string>> = { main: opsOn('main'), stack: opsOn('stack'), onboarding: opsOn('onboarding') };

const fail = (code: string, detail: string): Reply => ({ ok: false, error: { code, detail } });

/** Thrown by a handler: the page's promise rejects with this `BridgeError`. Under `failed` and `busy`, `detail` is a
 *  finished sentence in the display language, which the page shows as it is. */
export class BridgeFailure extends Error {
  readonly code: string;
  readonly detail: string;
  constructor(code: string, detail: string) {
    super(`${code}: ${detail}`);
    this.code = code;
    this.detail = detail;
  }
}

/** One op's main-process side: `args` as the page gave them, undefined for one left out; resolves to the JSON value. A method's type, so
 *  that a handler typed for its own op's arguments (ops/context.ts `PageOps`) is one too. */
export type Handler<P = unknown> = { handle(args: unknown[], page: P): unknown }['handle'];

/** Handler failure codes that are the user's or the privacy rules' answer, not a fault. */
const UNREPORTED: ReadonlySet<string> = new Set(['declined', 'blocked', 'plugin_off']);

/** `message` is the page's `{op, args}`. An op without a handler is
 *  `not_implemented`; a handler's thrown error other than `BridgeFailure` is `op_failed`. `report` gets each handler failure's op
 *  and error, never its arguments, except the UNREPORTED codes. */
export function handle<P>(surface: Surface, sender: Sender, message: unknown, handlers: ReadonlyMap<string, Handler<P>>,
  page?: P, report?: (op: string, error: { code: string; detail?: string }) => void): Reply | Promise<Reply> {
  if (!sender.mainFrame) return fail('forbidden_frame', 'not the main frame');
  if (sender.origin !== ORIGIN) return fail('forbidden_origin', sender.origin);
  const { op, args } = (message ?? {}) as { op?: unknown; args?: unknown };
  if (typeof op !== 'string' || !Array.isArray(args)) return fail('invalid_args', 'expected {op, args}');
  if (!allowed[surface].has(op)) return fail('op_not_allowed', op);
  const handler = handlers.get(op);
  if (!handler) return fail('not_implemented', op);
  return (async (): Promise<Reply> => {
    try {
      const value = await handler(args, page as P);
      return { ok: true, value: value === undefined ? null : value };
    } catch (e) {
      const reply = e instanceof BridgeFailure ? fail(e.code, e.detail) : fail('op_failed', errorText(e));
      if (!reply.ok && !UNREPORTED.has(reply.error.code)) report?.(op, reply.error);
      return reply;
    }
  })();
}
