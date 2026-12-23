// Carries out one wheel item through the bridge.
import { getBridge, type DesktopState } from '../../../../bridge';
import { setQuiet } from '../../../../bridge/agentd';
import { nextMorning } from '../../../../domain';
import { formatClock } from '../../../../../../protocol/ui-bridge/time.mts';
import i18next from '../../../../i18n';
import { navRoute } from '../../../../shell/nav';
import { readTable, startGame } from '../../cards/api';
import { reasonOrOff } from '../../reason';
import type { CmdActionId, CmdItem, CmdLevel } from '../actions';

/** A wheel item that runs; the others open a level or 自定义时长's card. */
export type RunItem = Pick<CmdItem, 'label' | 'to' | 'start' | 'play' | 'pose' | 'minutes'> & { id: Exclude<CmdActionId, CmdLevel | 'quietCustom'> };

type RunState = Pick<DesktopState, 'live' | 'freeRoam' | 'framing'> | null;

const MINUTE = 60_000;

/** Runs `item` and tells her bubble what came of it, where there is something to tell. */
export async function runCmdAction(item: RunItem, state: RunState): Promise<void> {
  const t = i18next.t;
  const { desktop, avatar, window } = getBridge();
  try {
    switch (item.id) {
      case 'collaborate':
        // The shell starts it on the saved scope.
        if (state?.live?.on || state?.live?.phase === 'starting') return;
        await desktop.action('collaborate');
        return;
      case 'stopShare':
        await desktop.action('collaborate', 'stop');
        return;
      case 'goChat':
      case 'goMmd':
      case 'goGenerate':
      case 'goMocap':
      case 'goFeatures':
        window.openMain(navRoute(item.to!));
        return;
      case 'playCards': {
        // agentd's start deals a new game over one already on the table; an ended one stays there until then.
        const g = (await readTable()).game;
        if (g === null || g.phase === 'game_over') await startGame();
        return;
      }
      case 'hide':
      case 'photo':
      case 'resize':
      case 'adjustCamera':
      case 'gift':
        await desktop.action(item.id);
        return;
      case 'quietFor': {
        const until = item.minutes == null ? nextMorning(Date.now()) : Date.now() + item.minutes * MINUTE;
        await setQuiet(until);
        return desktop.notice(until === Infinity ? t('surfaces:ring.receipt.quietOnUntilEnded') : t('surfaces:ring.receipt.quietOn', { time: formatClock(until) }), true);
      }
      case 'quietEnd':
        await setQuiet(null);
        return desktop.notice(t('surfaces:ring.receipt.quietEnd'), true);
      case 'home':
        await desktop.action('resetPosition');
        await desktop.action('resetBoxes');
        return;
      case 'roam':
        await desktop.action('freeRoam');
        return desktop.notice(t(state?.freeRoam ? 'surfaces:ring.receipt.roamOff' : 'surfaces:ring.receipt.roamOn'), true);
      case 'framing':
        await desktop.action('framing');
        return desktop.notice(t(state?.framing === 'bust' ? 'surfaces:ring.receipt.fullBody' : 'surfaces:ring.receipt.bust'), true);
      case 'stop':
        await desktop.action('stopPlay');
        return desktop.notice(t('surfaces:ring.receipt.stopped'), true);
      case 'dance':
      case 'playlist': {
        if (item.play !== undefined) {
          await avatar.playAction(item.play, 1);
          return;
        }
        // The list plays on from this dance with its own loop setting.
        const r = await avatar.playPlaylist({ start: item.start ?? 0 });
        if (!r.ok) desktop.notice(t('surfaces:ring.receipt.danceFailed', { name: item.label, reason: t(r.reason === 'empty' ? 'surfaces:ring.receipt.notInSetlist' : 'surfaces:ring.receipt.noResponse') }));
        return;
      }
      case 'pose':
        await desktop.action('pose', item.pose ?? undefined);
        return;
    }
  } catch (e) {
    desktop.notice(t('surfaces:ring.receipt.failed', { name: item.label, reason: reasonOrOff(e) }));
  }
}
