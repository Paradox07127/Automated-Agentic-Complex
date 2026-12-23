// Carries out one wheel item through the bridge.
import { getBridge, type DesktopState } from '../../../../bridge';
import { setMeeting, setQuiet } from '../../../../bridge/agentd';
import { nextMorning } from '../../../../domain';
import { formatClock } from '../../../../../../protocol/ui-bridge/time.mts';
import { bridgeFailure } from '../../../../domain/errorText';
import i18next from '../../../../i18n';
import { navRoute } from '../../../../shell/nav';
import { readTable, startGame } from '../../cards/api';
import { reasonOrOff } from '../../reason';
import { quietHeld, type CmdActionId, type CmdItem, type CmdLevel } from '../actions';

/** A wheel item that runs; the others open a level or 自定义时长's card. */
export type RunItem = Pick<CmdItem, 'label' | 'to' | 'start' | 'play' | 'pose' | 'minutes'> & { id: Exclude<CmdActionId, CmdLevel | 'quietCustom'> };

type RunState = Pick<DesktopState, 'live' | 'freeRoam' | 'framing' | 'quietUntil' | 'meeting' | 'pausedUntil' | 'plugins'> | null;

const MINUTE = 60_000;

/** Runs `item`; resolves with the line her bubble then shows, or null for none. */
export async function runCmdAction(item: RunItem, state: RunState): Promise<string | null> {
  const t = i18next.t;
  const { desktop, avatar, window } = getBridge();
  try {
    switch (item.id) {
      case 'collaborate':
        // The shell starts it on the saved scope.
        if (state?.live?.on || state?.live?.phase === 'starting') return null;
        await desktop.action('collaborate');
        return null;
      case 'stopShare':
        await desktop.action('collaborate', 'stop');
        return null;
      case 'setupShare':
      case 'goChat':
      case 'goMmd':
      case 'goGenerate':
      case 'goMocap':
      case 'goFeatures':
        window.openMain(navRoute(item.to!));
        return null;
      case 'playCards': {
        // agentd's start deals a new game over one already on the table; an ended one stays there until then.
        const g = (await readTable()).game;
        if (g === null || g.phase === 'game_over') await startGame();
        return null;
      }
      case 'hide':
      case 'photo':
      case 'resize':
      case 'adjustCamera':
      case 'gift':
        await desktop.action(item.id);
        return null;
      case 'quietFor': {
        const until = item.minutes == null ? nextMorning(Date.now()) : Date.now() + item.minutes * MINUTE;
        const kept = await setQuiet(until);
        return t('surfaces:ring.receipt.quietOn', { time: formatClock(kept ?? until) });
      }
      case 'meeting':
        await setMeeting(true);
        return t('surfaces:ring.receipt.meetingOn');
      case 'pauseObserve': {
        // agentd counts the hour from when it takes the request, not from when the shell has read its state again.
        const from = Date.now();
        await desktop.action('pauseObservation');
        return t('surfaces:ring.receipt.observePaused', { time: formatClock(from + 60 * MINUTE) });
      }
      case 'quietEnd': {
        // Both, in this order, whatever the snapshot said: ending quiet gives 开会 back as it was before it.
        const held = quietHeld(state, Date.now());
        const quiet = await setQuiet(null);
        const meeting = await setMeeting(false);
        // Native fails a resume `unconfirmed` when agentd's reply still holds a pause: not ended, as quiet or 开会 left on.
        const resumed = !state?.plugins.includes('screen_awareness') || (await desktop.action('resumeObservation').then(
          () => true,
          (e: unknown) => {
            if (bridgeFailure(e).code === 'unconfirmed') return false;
            throw e;
          },
        ));
        if (quiet !== null || meeting || !resumed) return t('surfaces:ring.receipt.quietEndUnconfirmed');
        return t(held.paused && !held.quiet && !held.meeting ? 'surfaces:ring.receipt.observeResumed' : 'surfaces:ring.receipt.quietEnd');
      }
      case 'home':
        await desktop.action('resetPosition');
        await desktop.action('resetBoxes');
        return null;
      case 'roam':
        await desktop.action('freeRoam');
        return t(state?.freeRoam ? 'surfaces:ring.receipt.roamOff' : 'surfaces:ring.receipt.roamOn');
      case 'framing':
        await desktop.action('framing');
        return t(state?.framing === 'bust' ? 'surfaces:ring.receipt.fullBody' : 'surfaces:ring.receipt.bust');
      case 'stop':
        await desktop.action('stopPlay');
        return t('surfaces:ring.receipt.stopped');
      case 'dance':
      case 'playlist': {
        if (item.play !== undefined) {
          await avatar.playAction(item.play, 1);
          return null;
        }
        // The list plays on from this dance with its own loop setting.
        const r = await avatar.playPlaylist({ start: item.start ?? 0 });
        return r.ok ? null : t('surfaces:ring.receipt.danceFailed', { name: item.label, reason: t(r.reason === 'empty' ? 'surfaces:ring.receipt.notInSetlist' : 'surfaces:ring.receipt.noResponse') });
      }
      case 'pose':
        await desktop.action('pose', item.pose ?? undefined);
        return null;
    }
  } catch (e) {
    return t('surfaces:ring.receipt.failed', { name: item.label, reason: reasonOrOff(e) });
  }
}
