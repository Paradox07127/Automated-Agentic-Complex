// The op registry: each namespace's handlers by op name. An op without one answers `not_implemented`.
import { opsOn } from '../../../../../protocol/ui-bridge/ops.mts';
import { BridgeFailure, type Handler } from '../../common/bridge.ts';
import type { OpName } from '../../common/op-types.ts';
import type { PageSession } from '../../common/page.ts';
import { rejected } from '../../common/routes.ts';
import { agentdOps } from './agentd.ts';
import { appOps } from './app.ts';
import { avatarOps } from './avatar.ts';
import { characterOps, mmdOps } from './character.ts';
import { clipboardOps } from './clipboard.ts';
import { computerUseOps } from './computer-use.ts';
import type { OpsContext } from './context.ts';
import { eventsOps } from './events.ts';
import { filesOps } from './files.ts';
import { guideOps } from './guide.ts';
import { logsOps } from './logs.ts';
import { onboardingOps } from './onboarding.ts';
import { openOps } from './open.ts';
import { permissionsOps } from './permissions.ts';
import { previewOps } from './preview.ts';
import { servicesOps } from './services.ts';
import { settingsOps } from './settings.ts';
import { supervisorOps } from './supervisor.ts';

export type { OpsContext } from './context.ts';

export function registry(ctx: OpsContext): Map<string, Handler<PageSession>> {
  const namespaces = [agentdOps, eventsOps, supervisorOps, appOps, settingsOps, openOps, filesOps, clipboardOps,
    characterOps, mmdOps, onboardingOps, guideOps, avatarOps, previewOps, permissionsOps, computerUseOps, logsOps, servicesOps];
  return new Map(namespaces.flatMap((ns) => Object.entries(ns(ctx))));
}

/** What the pages ask for where config.json did not load: why, the logs, and the saved settings they are drawn with. */
const UNLOADED_OPS: ReadonlySet<string> = new Set<OpName>(['app.runtime', 'app.onRuntime', 'app.info', 'app.action', 'logs.sources', 'logs.read',
  'logs.errors', 'settings.schema', 'settings.read', 'settings.save', 'settings.onChange', 'settings.desktopShortcut', 'services.read',
  'supervisor.state', 'open.url', 'clipboard.writeText', 'window.onRoute', 'events.unsubscribe']);

/** `registry` where config.json did not load: every op but UNLOADED_OPS answers `no_config`. */
export function unloadedRegistry(ctx: OpsContext): Map<string, Handler<PageSession>> {
  const ops = new Map([appOps, logsOps, settingsOps, servicesOps, supervisorOps, openOps, clipboardOps, eventsOps].flatMap((ns) => Object.entries(ns(ctx))));
  for (const op of opsOn(ctx.surface)) if (!UNLOADED_OPS.has(op)) ops.set(op, () => { throw new BridgeFailure('no_config', op); });
  // Its answer names the error itself.
  return ops.set('agentd.request', () => rejected('no_config', ''));
}
