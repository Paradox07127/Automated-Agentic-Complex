import { failureReason, knownFailure } from '../../common/agentd.ts';
import { i18n } from '../../common/i18n.ts';
import { type Inbox, iconState, MENU_ROUTES, MENU_STATE_DEFAULTS, type MenuBarStatus, type MenuOption, type MenuState } from '../../common/menus.ts';
import type { PushToTalk } from '../../common/push-to-talk.ts';
import { sessionsRoute } from '../../common/stack-cards.ts';
import type { CharacterSwitch, SwitchOutcome } from '../../common/switch.ts';
import type { DesktopAssembly } from '../desktop/assembly.ts';
import type { ObservationControl } from '../ops/observation.ts';
import type { AvatarPlacer } from '../placement/controller.ts';
import type { HostLink } from '../renderer/link.ts';
import { themedTrayIcon } from '../platform/index.ts';
import { type IconBitmap, iconBitmap } from './icon.ts';
import type { MenuPorts } from './items.ts';
import { UPDATE_MESSAGE } from '../../../../../protocol/ui-bridge/shell.mts';

interface ShellMenusOptions {
  characters(): MenuOption[] | null;
  currentCharacter(): string | null;
  processes(): Pick<MenuBarStatus, 'agentdConnected' | 'childFailed' | 'restarting'>;
  link: Pick<HostLink, 'hidden' | 'connected' | 'clickThroughAll'> | null;
  setHidden(hidden: boolean): void;
  switcher: Pick<CharacterSwitch, 'busy' | 'switchOutcome'> | null;
  observation: Pick<ObservationControl, 'state' | 'quietUntil' | 'load'> | null;
  pushToTalk: Pick<PushToTalk, 'speaking'> | null;
  desktop(): Pick<DesktopAssembly, 'resetOffsets'> | null;
  placer(): Pick<AvatarPlacer, 'resetPosition'> | null;
  restartChildren(): void;
  openMain(route: string): void;
  quit(): void;
  notice(id: string, title: string): void;
  setIcon(icon: IconBitmap): void;
  recent: Pick<Inbox, 'rows' | 'open' | 'markAllRead'>;
}

interface ShellMenus {
  state(): MenuState;
  ports(): MenuPorts;
  refreshIcon(): void;
  pendingApprovalsChanged(count: number): void;
}

function switchFailure(outcome: SwitchOutcome): string | null {
  if (outcome.kind === 'noAvatar') return i18n.t('menus:shell.rendererNotConnected');
  if (outcome.kind !== 'failed') return null;
  if (outcome.reason === 'timeout') return i18n.t('menus:shell.rendererTimeout');
  if (outcome.reason === 'not_connected') return i18n.t('menus:shell.rendererNotConnected');
  return readable(outcome.reason);
}

/** '' for a code the failure table lacks. */
const readable = (reason: string): string => (knownFailure(reason) ? failureReason(reason) : /^[a-z0-9_]*$/.test(reason) ? '' : reason);

export function openAnnouncement(recent: Pick<Inbox, 'open'>, openMain: (route: string) => void, id: string): boolean {
  const session = recent.open(id), route = id === UPDATE_MESSAGE ? MENU_ROUTES.update : session === null ? null : sessionsRoute(session);
  if (route !== null) openMain(route);
  return route !== null;
}

export function shellMenus(o: ShellMenusOptions): ShellMenus {
  const { link, switcher, observation } = o;
  let pending = 0;

  const refreshIcon = () => {
    o.setIcon(iconBitmap(iconState({
      ...o.processes(),
      pendingApprovals: pending, recording: o.pushToTalk?.speaking ?? false, avatarHidden: link?.hidden ?? false,
      switching: switcher?.busy ?? false,
      observationPaused: observation?.state.pausedUntil != null, meetingMode: observation?.state.meeting ?? false,
      clickThroughAll: link?.clickThroughAll ?? false, quietUntil: observation?.quietUntil() ?? null,
    }), pending, themedTrayIcon()));
  };

  const state = (): MenuState => {
    const characters = o.characters();
    if (observation && o.processes().agentdConnected) void observation.load().then(refreshIcon);
    return {
      ...MENU_STATE_DEFAULTS,
      recent: o.recent.rows(),
      configError: characters ? null : i18n.t('menus:shell.configError'),
      characters: characters ?? [],
      currentCharacter: o.currentCharacter(),
      characterSwitching: switcher?.busy ?? false,
      avatarHidden: link?.hidden ?? false, avatarConnected: link?.connected ?? false,
    };
  };

  const ports = (): MenuPorts => {
    const desktop = o.desktop(), placer = o.placer(), recent = o.recent;
    return {
      openMain: o.openMain, quit: o.quit,
      openAnnouncement: (id) => { openAnnouncement(recent, o.openMain, id); },
      markAllAnnouncementsRead: () => recent.markAllRead(),
      setHidden: link ? o.setHidden : undefined,
      resetPosition: placer ? () => placer.resetPosition() : undefined,
      resetPanels: desktop ? () => desktop.resetOffsets() : undefined,
      switchCharacter: switcher ? (id) => {
        void switcher.switchOutcome(id).then((outcome) => {
          const why = switchFailure(outcome);
          if (why === null) return;
          const name = o.characters()?.find((c) => c.id === id)?.name ?? id;
          o.notice('switch-failed', why === '' ? i18n.t('menus:shell.switchFailed', { name }) : i18n.t('menus:shell.switchFailedWhy', { name, why }));
        });
      } : undefined,
      restartChildren: o.restartChildren,
    };
  };

  return {
    state, ports, refreshIcon,
    pendingApprovalsChanged: (count) => {
      if (count === pending) return;
      pending = count;
      refreshIcon();
    },
  };
}
