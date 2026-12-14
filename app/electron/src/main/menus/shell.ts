// The menus and the menu bar icon as index.ts wires them: the state a menu opens with, the ports its
// items call, and the icon drawn again on each change it shows.
import { failureReason, knownFailure } from '../../common/agentd.ts';
import { i18n } from '../../common/i18n.ts';
import { iconState, MENU_STATE_DEFAULTS, type MenuBarStatus, type MenuOption, type MenuState } from '../../common/menus.ts';
import type { PushToTalk } from '../../common/push-to-talk.ts';
import type { RecentAnnouncements } from '../../common/recent-announcements.ts';
import { mainRoute } from '../../common/stack-cards.ts';
import type { CharacterSwitch, SwitchOutcome } from '../../common/switch.ts';
import type { DesktopAssembly } from '../desktop/assembly.ts';
import type { ObservationControl } from '../ops/observation.ts';
import type { AvatarPlacer } from '../placement/controller.ts';
import type { HostLink } from '../renderer/link.ts';
import { type IconBitmap, iconBitmap } from './icon.ts';
import type { MenuPorts } from './items.ts';

export interface ShellMenusOptions {
  /** The roster; null when config.json did not load. */
  characters(): MenuOption[] | null;
  /** The character the app launched with; '' for none. */
  launched: string;
  currentCharacter?(): string | null;
  /** processStatus of the children now. */
  processes(): Pick<MenuBarStatus, 'agentdConnected' | 'childFailed' | 'restarting'>;
  link: Pick<HostLink, 'hidden' | 'clickThroughAll' | 'currentCharacter'> | null;
  switcher: Pick<CharacterSwitch, 'busy' | 'switchOutcome'> | null;
  observation: Pick<ObservationControl, 'state' | 'quietUntil' | 'load' | 'setQuiet'> | null;
  pushToTalk: Pick<PushToTalk, 'held'> | null;
  /** The desktop panels; null until the app is ready. */
  desktop(): Pick<DesktopAssembly, 'resetOffsets'> | null;
  placer(): Pick<AvatarPlacer, 'resetPosition'> | null;
  restartChildren(): void;
  openMain(route: string): void;
  quit(): void;
  /** companion.log. */
  log(line: string): void;
  /** A notice card on the stack, under `id`. */
  notice(id: string, title: string): void;
  /** Puts the icon in the menu bar or the notification area. */
  setIcon?(icon: IconBitmap): void;
  /** 最近消息; absent leaves it empty. */
  recent?: Pick<RecentAnnouncements, 'rows' | 'open' | 'markAllRead'>;
}

export interface ShellMenus {
  /** Read when a menu opens. */
  state(): MenuState;
  /** Read when a menu opens; an absent port greys its item. */
  ports(): MenuPorts;
  /** refreshStatusIcon: after each change of a child, her visibility, recording, quiet or a character switch. */
  refreshIcon(): void;
  /** StackSource.onCount. */
  pendingApprovalsChanged(count: number): void;
}

/** Why a switch did not reach its character, in the words the shell uses for the same failure elsewhere; null when it
 *  switched or a later pick took its place. */
function switchFailure(outcome: SwitchOutcome): string | null {
  if (outcome.kind === 'noAvatar') return i18n.t('menus:shell.rendererNotConnected');
  if (outcome.kind !== 'failed') return null;
  if (outcome.reason === 'timeout') return i18n.t('menus:shell.rendererTimeout');
  if (outcome.reason === 'not_connected') return i18n.t('menus:shell.rendererNotConnected');
  return readable(outcome.reason);
}

/** A reason the user can read: the failure table's words for its code in the display language, else the text itself; '' for a
 *  code the table lacks (left to the log). */
const readable = (reason: string): string => (knownFailure(reason) ? failureReason(reason) : /^[a-z0-9_]*$/.test(reason) ? '' : reason);

/** 最近消息's pick, from the menu or the console: read, and the sessions page with its session selected; one without a
 *  session leads nowhere. */
export function openAnnouncement(recent: Pick<RecentAnnouncements, 'open'>, openMain: (route: string) => void, id: string): void {
  const session = recent.open(id);
  if (session !== null) openMain(mainRoute('/overview', [['sel', session], ['focus', `task-${session}`]]));
}

export function shellMenus(o: ShellMenusOptions): ShellMenus {
  const { link, switcher, observation } = o;
  let pending = 0;

  const refreshIcon = () => {
    if (!o.setIcon) return;
    o.setIcon(iconBitmap(iconState({
      ...o.processes(),
      pendingApprovals: pending, recording: o.pushToTalk?.held ?? false, avatarHidden: link?.hidden ?? false,
      switching: switcher?.busy ?? false,
      observationPaused: observation?.state.pausedUntil != null, meetingMode: observation?.state.meeting ?? false,
      clickThroughAll: link?.clickThroughAll ?? false, quietUntil: observation?.quietUntil() ?? null,
    }), pending));
  };

  const current = () => o.currentCharacter ? o.currentCharacter() : link?.currentCharacter ?? (o.launched === '' ? null : o.launched);

  const state = (): MenuState => {
    const characters = o.characters();
    // refreshObservationState: quiet, meeting and pause set elsewhere show in the icon once agentd answers.
    if (observation && o.processes().agentdConnected) void observation.load().then(refreshIcon);
    return {
      ...MENU_STATE_DEFAULTS,
      recent: o.recent?.rows() ?? [],
      configError: characters ? null : i18n.t('menus:shell.configError'),
      quiet: (observation?.quietUntil() ?? null) !== null,
      characters: characters ?? [],
      currentCharacter: current(),
      characterSwitching: switcher?.busy ?? false,
    };
  };

  const ports = (): MenuPorts => {
    const desktop = o.desktop(), placer = o.placer(), recent = o.recent;
    return {
      openMain: o.openMain, quit: o.quit, log: o.log,
      openAnnouncement: recent ? (id) => openAnnouncement(recent, o.openMain, id) : undefined,
      markAllAnnouncementsRead: recent ? () => recent.markAllRead() : undefined,
      // applyQuiet: the icon follows once agentd has it.
      setQuiet: observation ? async (until) => {
        await observation.setQuiet(until);
        refreshIcon();
      } : undefined,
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
