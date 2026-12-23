// The main process side of `window.agenticComplex`: op names and surfaces from protocol/ui-bridge/ops.json.
import ops from '../../../../protocol/ui-bridge/ops.json' with { type: 'json' };
import helper from '../../../../protocol/C12-platform-helper/ops.json' with { type: 'json' };
import onboarding from '../../../../protocol/ui-bridge/onboarding-ops.json' with { type: 'json' };
import { ORIGIN } from './ui.ts';
import type { UiLanguage } from '../../../../protocol/i18n/language.mts';
import { errorText } from '../../../../protocol/ui-bridge/values.mts';
import type { ShellPlatform } from '../../../../protocol/ui-bridge/shell.mts';

export type Surface = 'main' | 'stack' | 'onboarding';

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

/** `host.avatar` is whether this launch has an avatar host (a renderer is configured), `host.voice` whether this system can take
 *  voice input: the `host:…` bits follow them.
 *  `desktopShortcut` is whether `settings.desktopShortcut` answers other than null; it holds for the whole launch. */
export function boot(surface: Surface, platform: ShellPlatform, host: { avatar: boolean; voice: boolean }, language: UiLanguage, desktopShortcut: boolean): Boot {
  const bits = Object.fromEntries(Object.entries(ops.capabilities[surface])
    .map(([name, v]) => [name, v === true || (v === 'host:avatar' && host.avatar) || (v === 'host:voice' && host.voice)]));
  if (platform === 'windows') {
    // Windows's open panel takes files or a folder, not both (platform/index.ts filesOrFolderProperties).
    bits.filesOrFolderPicker = false;
  }
  bits.desktopShortcut = desktopShortcut;
  return { surface, platform, capabilities: bits, ops: [...ops.ops, ...onboarding.ops], kinds: ops.kinds, language };
}

const allowed: Record<Surface, ReadonlySet<string>> = {
  main: new Set(ops.surfaces.main), stack: new Set(ops.surfaces.stack), onboarding: new Set(ops.surfaces.onboarding),
};

const fail = (code: string, detail: string): Reply => ({ ok: false, error: { code, detail } });

/** Thrown by a handler: the page's promise rejects with this `BridgeError`. Under `failed`, and no other code, `detail` is a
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

/** One op's main-process side: `args` has null for each argument the page left out; resolves to the JSON value. */
export type Handler<P = unknown> = (args: unknown[], page: P) => unknown;

/** Handler failure codes that are the user's or the privacy rules' answer, not a fault. */
const UNREPORTED: ReadonlySet<string> = new Set(['declined', 'blocked']);

/** `message` is the page's `{op, args}`. An op without a handler is
 *  `not_implemented`; a handler's thrown error other than `BridgeFailure` is `op_failed`. `report` gets each handler failure's op
 *  and code, never its arguments or detail, except the UNREPORTED codes. */
export function handle<P>(surface: Surface, sender: Sender, message: unknown, handlers: ReadonlyMap<string, Handler<P>>,
  page?: P, report?: (op: string, code: string) => void): Reply | Promise<Reply> {
  if (!sender.mainFrame) return fail('forbidden_frame', 'not the main frame');
  if (sender.origin !== ORIGIN) return fail('forbidden_origin', sender.origin);
  const { op, args } = (message ?? {}) as { op?: unknown; args?: unknown };
  if (typeof op !== 'string' || !Array.isArray(args)) return fail('invalid_args', 'expected {op, args}');
  if (!allowed[surface].has(op)) return fail('op_not_allowed', op);
  const handler = handlers.get(op);
  if (!handler) return fail('not_implemented', op);
  return (async (): Promise<Reply> => {
    try {
      const value = await handler(args.map((a) => a ?? null), page as P);
      return { ok: true, value: value === undefined ? null : value };
    } catch (e) {
      const reply = e instanceof BridgeFailure ? fail(e.code, e.detail) : fail('op_failed', errorText(e));
      if (!reply.ok && !UNREPORTED.has(reply.error.code)) report?.(op, reply.error.code);
      return reply;
    }
  })();
}
