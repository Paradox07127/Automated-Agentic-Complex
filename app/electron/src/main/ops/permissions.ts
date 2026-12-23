// `permissions.*`: the system grants the platform helper reads and asks for,
// and the system settings page of each. macOS's notification grant is the app's, which Electron can neither read nor ask
// for: the helper does both. Windows' is the toast setting of the app, which the helper reads and the user changes in Settings.
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { PLUGINS } from '../../../../../protocol/plugins/plugins.generated.mts';
import { DRAG_GRANTS, type DragGrantKind, PERMISSION_KINDS, type PermissionKind, type ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';
import { finite } from '../interactive-overlay.ts';
import { grantPrompts } from '../platform/index.ts';
import type { Ops, OpsContext } from './context.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

type WebState = 'granted' | 'denied' | 'notDetermined' | 'unsupported';
type Helper = NonNullable<OpsContext['helper']>;

/** The kinds each helper was asked for; macOS shows its prompt only for the first request. */
const asked = new WeakMap<Helper, Set<string>>();

/** A helper reading as protocol.ts `PermissionState`. */
function webState(kind: string, reading: unknown, helper?: Helper | null): WebState {
  if (reading === 'notApplicable') return 'unsupported';
  // The system cannot tell a refused screen recording or accessibility grant from one never asked; one we asked for is refused.
  if (kind === 'screenRecording' || kind === 'accessibility') {
    return reading === 'granted' ? 'granted' : helper && asked.get(helper)?.has(kind) ? 'denied' : 'notDetermined';
  }
  return reading === 'granted' || reading === 'denied' || reading === 'notDetermined' ? reading : 'unsupported';
}

/** `permissions.status`' result, or null when the helper did not answer. */
export async function helperStatus(ctx: Pick<OpsContext, 'helper' | 'log'>): Promise<Record<string, unknown> | null> {
  if (!ctx.helper) return null;
  const reply = await ctx.helper.request('permissions.status', {});
  if (reply.ok) return reply.result;
  ctx.log(`helper permissions.status failed code=${reply.error.code}`);
  return null;
}

/** One grant's protocol.ts `PermissionState` now. */
export async function readGrant(ctx: Pick<OpsContext, 'helper' | 'log'>, kind: string): Promise<string> {
  const status = await helperStatus(ctx);
  return status ? webState(kind, status[kind], ctx.helper) : 'unsupported';
}

/** `permissions.request` for one of the helper's kinds; its state, or null when the helper did not answer. */
async function helperRequest(ctx: Pick<OpsContext, 'helper' | 'log'>, kind: string): Promise<unknown> {
  if (!ctx.helper) return null;
  const reply = await ctx.helper.request('permissions.request', { kind });
  if (reply.ok) {
    asked.set(ctx.helper, (asked.get(ctx.helper) ?? new Set()).add(kind));
    return reply.result.state;
  }
  ctx.log(`helper permissions.request kind=${kind} failed code=${reply.error.code}`);
  return null;
}

/** The grants plug-in `id`'s captures need (plugins.json `permissions`); push-to-talk asks for the microphone when it first records. */
const pluginGrants = (id: string): readonly string[] => (PLUGINS.find((p) => p.id === id)?.permissions ?? []).filter((k) => k !== 'microphone');

/** On macOS, has the helper, which captures, ask once for each grant `plugins` need and it lacks: its captures only check,
 *  so without this the system never shows its prompt nor lists the app. */
export async function askForPluginGrants(ctx: Pick<OpsContext, 'helper' | 'platform' | 'log'>, plugins: readonly string[]): Promise<void> {
  const { platform } = ctx;
  if (!grantPrompts(platform)) return;
  const kinds = [...new Set(plugins.flatMap(pluginGrants))].sort();
  if (kinds.length === 0) return;
  const status = await helperStatus(ctx);
  if (status === null) return;
  for (const kind of kinds) if (status[kind] !== 'granted') await helperRequest(ctx, kind);
}

const SECURITY = 'x-apple.systempreferences:com.apple.preference.security?';
/** Each grant's system settings page. */
const PANES: Record<ShellPlatform, Record<string, string>> = {
  mac: {
    screenRecording: `${SECURITY}Privacy_ScreenCapture`, accessibility: `${SECURITY}Privacy_Accessibility`,
    microphone: `${SECURITY}Privacy_Microphone`, automation: `${SECURITY}Privacy_Automation`, browserAutomation: `${SECURITY}Privacy_Automation`,
    loginItems: 'x-apple.systempreferences:com.apple.LoginItems-Settings.extension', inputMonitoring: `${SECURITY}Privacy_ListenEvent`,
    notifications: 'x-apple.systempreferences:com.apple.Notifications-Settings.extension',
  },
  windows: { microphone: 'ms-settings:privacy-microphone', notifications: 'ms-settings:notifications' },
};

/** Opens a protocol.ts `SystemSettingsPane`; throws when there is none or it did not open. Without `ask` the screen
 *  recording and accessibility panes open without the app asking first, which the guide's drag stands in for. */
export async function openSettings(ctx: OpsContext, pane: string, ask = true): Promise<void> {
  const platform = ctx.platform, url = PANES[platform][pane];
  // These two panes list the app only after it asked once.
  if (ask && grantPrompts(platform) && (pane === 'screenRecording' || pane === 'accessibility')) await helperRequest(ctx, pane);
  try {
    if (url === undefined) throw new Error(`no page for ${pane}`);
    await ctx.shell.openExternal(url);
  } catch (e) {
    ctx.log(`open settings ${pane} failed: ${errorText(e)}`);
    throw new BridgeFailure('failed', i18n.t('appMain:permissions.openFailed'));
  }
}

export function permissionsOps(ctx: OpsContext): Ops {
  const { platform } = ctx, prompts = grantPrompts(platform);
  // Windows has a grant for the microphone and the toast setting only, so the page lists no other.
  const kinds = prompts ? PERMISSION_KINDS : ['microphone', 'notifications'];
  return {
    'permissions.status': async () => {
      const status = await helperStatus(ctx);
      // Unknown, not unsupported: the page reads unsupported as a grant this system does not need.
      if (status === null) throw new BridgeFailure('unavailable', 'the helper did not answer');
      return Object.fromEntries(kinds.map((k) => [k, webState(k, status[k], ctx.helper)]));
    },
    'permissions.request': async ([kind]) => {
      if (typeof kind !== 'string' || !PERMISSION_KINDS.includes(kind as PermissionKind)) throw new BridgeFailure('invalid_args', 'permission kind');
      if (!prompts && kind === 'notifications') return 'unsupported';
      const state = await helperRequest(ctx, kind);
      if (state === null) throw new BridgeFailure('unavailable', 'the helper did not answer');
      return webState(kind, state, ctx.helper);
    },
    'permissions.guide': async ([kind, from]) => {
      if (typeof kind !== 'string' || !DRAG_GRANTS.includes(kind as DragGrantKind)) throw new BridgeFailure('invalid_args', 'permission kind');
      const r = from as Record<string, unknown> | null;
      if (!finite(r?.x, r?.y, r?.width, r?.height)) throw new BridgeFailure('invalid_args', '{x, y, width, height}');
      if (!ctx.grantGuide) throw new BridgeFailure('not_implemented', 'permissions.guide');
      // A list that takes no drop offers the app under its + only after the app asked.
      if (!ctx.grantGuide.drops) await helperRequest(ctx, kind);
      await openSettings(ctx, kind, false);
      return ctx.grantGuide.begin(kind as DragGrantKind, { x: r!.x as number, y: r!.y as number, width: r!.width as number, height: r!.height as number });
    },
    'permissions.openSettings': async ([pane]) => {
      if (typeof pane !== 'string' || !(PERMISSION_KINDS.includes(pane as PermissionKind) || pane === 'loginItems')) {
        throw new BridgeFailure('invalid_args', 'settings pane');
      }
      await openSettings(ctx, pane);
      return null;
    },
  };
}
