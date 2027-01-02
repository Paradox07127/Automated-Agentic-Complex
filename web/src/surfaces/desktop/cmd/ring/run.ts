// Carries out one wheel item through the bridge.
import { getBridge, type DesktopState } from '../../../../bridge';
import { setQuiet, stopWatch } from '../../../../bridge/agentd';
import { nextMorning } from '../../../../domain';
import { formatClock } from '../../../../../../protocol/ui-bridge/time.mts';
import i18next from '../../../../i18n';
import { switchCharacter } from '../../../../features/character/switchCharacter';
import { navRoute } from '../../../../shell/nav';
import { dealCards } from '../../cards/deal';
import { reasonOrOff } from '../../reason';
import type { CmdActionId, CmdItem, CmdLevel } from '../actions';

/** A wheel item that runs; the others open a level or 自定义时长's card. */
export type RunItem = Pick<CmdItem, 'label' | 'to' | 'start' | 'resume' | 'play' | 'pose' | 'minutes' | 'frame' | 'who' | 'gift'> & { id: Exclude<CmdActionId, CmdLevel | 'quietCustom'> };

type RunState = Pick<DesktopState, 'live' | 'freeRoam' | 'character'> | null;

const MINUTE = 60_000;

/** Runs `item` and tells her bubble what came of it, where there is something to tell. `switching`: another character is on her way. */
export async function runCmdAction(item: RunItem, state: RunState, switching: boolean): Promise<void> {
  const t = i18next.t;
  const { desktop, avatar, dances, window } = getBridge();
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
      case 'goWatch':
      case 'goCharacter':
      case 'goWindow':
        window.openMain(navRoute(item.to!));
        return;
      case 'stopWatch':
        await stopWatch();
        return;
      case 'playCards':
        await dealCards();
        return;
      case 'hide':
      case 'show':
      case 'photo':
      case 'water':
      case 'adjustCamera':
        await desktop.action(item.id);
        return;
      case 'gift':
        await desktop.action('gift', ...(item.gift === undefined ? [] : [item.gift]));
        return;
      case 'putOn':
        await avatar.putOn();
        return desktop.notice(t('surfaces:ring.receipt.putOn'), true);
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
      case 'frame':
        await desktop.action('framing', item.frame);
        return desktop.notice(t(`surfaces:ring.receipt.framing.${item.frame!}`), true);
      case 'who': {
        if (item.who === state?.character?.id && !switching) return;
        const failure = await switchCharacter(item.who!);
        // A newer choice took its place.
        if (failure && failure.failure.code !== 'superseded') desktop.notice([t('character:name.switchFailed', { name: item.label }), failure.reason].join(' │ '));
        return;
      }
      case 'stop':
        await desktop.action('stopPlay');
        return desktop.notice(t('surfaces:ring.receipt.stopped'), true);
      case 'dance':
      case 'playlist': {
        if (item.play !== undefined) {
          await avatar.playAction(item.play, 1);
          return;
        }
        // The queue plays on from this dance with its own loop setting.
        const r = await dances.play(...(item.resume ? [{ resume: item.resume }] : item.start !== undefined ? [{ start: item.start }] : []));
        if (!r.ok && r.reason !== 'called_off') desktop.notice(t('surfaces:ring.receipt.danceFailed', { name: item.label, reason: t(r.reason === 'empty' ? 'surfaces:ring.receipt.notInQueue' : 'surfaces:ring.receipt.noResponse') }));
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
