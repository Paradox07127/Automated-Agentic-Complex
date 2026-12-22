// Carries out one wheel item through the bridge; every item ends in a closed panel or a receipt.
import type { DesktopState, AgenticComplexBridge } from '../../../../bridge';
import { AgentdCallError, setMeeting, setQuiet } from '../../../../bridge/agentd';
import { nextMorning, type Severity } from '../../../../domain';
import { formatClock } from '../../../../../../protocol/ui-bridge/time.mts';
import { bridgeFailure, failureText } from '../../../../domain/errorText';
import i18next from '../../../../i18n';
import { navRoute, type NavTarget } from '../../../../shell/nav';
import { readTable, startGame } from '../../cards/api';
import { quietHeld, type CmdActionId, type CmdLevel } from '../actions';

export type Outcome = { kind: 'close' } | { kind: 'receipt'; text: string; tone: Severity };

/** A wheel item that runs (动作, 免打扰, 展示, 位置与大小, 玩法, 舞蹈 and 姿态 open a level instead, 自定义时长 its card). */
export interface RunItem {
  id: Exclude<CmdActionId, CmdLevel | 'quietCustom'>;
  label: string;
  to?: NavTarget;
  /** A dance's, or 播放歌单's, index in her saved setlist. */
  start?: number;
  /** A dance outside her setlist: its action id. */
  play?: string;
  /** A pose's row id, null for 自动. */
  pose?: string | null;
  /** 免打扰's length in minutes; null is 到明早 7 点. */
  minutes?: number | null;
}

interface RunContext {
  bridge: AgenticComplexBridge;
  state: Pick<DesktopState, 'live' | 'freeRoam' | 'framing' | 'quietUntil' | 'meeting' | 'pausedUntil' | 'plugins'> | null;
  now: () => number;
}

const MINUTE = 60_000;
const CLOSE: Outcome = { kind: 'close' };
const receipt = (text: string, tone: Severity = 'success'): Outcome => ({ kind: 'receipt', text, tone });

export async function runCmdAction(item: RunItem, { bridge, state, now }: RunContext): Promise<Outcome> {
  const t = i18next.t;
  try {
    switch (item.id) {
      case 'collaborate':
        // The shell starts it on the saved scope.
        if (state?.live?.on || state?.live?.phase === 'starting') return CLOSE;
        await bridge.desktop.action('collaborate');
        return CLOSE;
      case 'stopShare':
        await bridge.desktop.action('collaborate', 'stop');
        return CLOSE;
      case 'setupShare':
      case 'goChat':
      case 'goMmd':
      case 'goGenerate':
      case 'goMocap':
      case 'goFeatures':
        if (item.to) bridge.window.openMain(navRoute(item.to));
        return CLOSE;
      case 'playCards': {
        // agentd's start deals a new game over one already on the table; an ended one stays there until then.
        const g = (await readTable()).game;
        if (g === null || g.phase === 'game_over') await startGame();
        return CLOSE;
      }
      case 'hide':
        await bridge.desktop.action('hide');
        return CLOSE;
      case 'photo':
        await bridge.desktop.action('photo');
        return CLOSE;
      case 'resize':
        await bridge.desktop.action('resize');
        return CLOSE;
      case 'quietFor': {
        const until = item.minutes == null ? nextMorning(now()) : now() + item.minutes * MINUTE;
        const kept = await setQuiet(until);
        return receipt(t('surfaces:ring.receipt.quietOn', { time: formatClock(kept ?? until) }));
      }
      case 'meeting':
        await setMeeting(true);
        return receipt(t('surfaces:ring.receipt.meetingOn'));
      case 'pauseObserve': {
        // agentd counts the hour from when it takes the request, not from when the shell has read its state again.
        const from = now();
        await bridge.desktop.action('pauseObservation');
        return receipt(t('surfaces:ring.receipt.observePaused', { time: formatClock(from + 60 * MINUTE) }));
      }
      case 'quietEnd': {
        // Both, in this order, whatever the snapshot said: ending quiet gives 开会 back as it was before it.
        const held = quietHeld(state, now());
        const quiet = await setQuiet(null);
        const meeting = await setMeeting(false);
        // Native fails a resume `unconfirmed` when agentd's reply still holds a pause: not ended, as quiet or 开会 left on.
        const resumed = !state?.plugins.includes('screen_awareness') || (await bridge.desktop.action('resumeObservation').then(
          () => true,
          (e: unknown) => {
            if (bridgeFailure(e).code === 'unconfirmed') return false;
            throw e;
          },
        ));
        if (quiet !== null || meeting || !resumed) return receipt(t('surfaces:ring.receipt.quietEndUnconfirmed'), 'danger');
        return receipt(t(held.paused && !held.quiet && !held.meeting ? 'surfaces:ring.receipt.observeResumed' : 'surfaces:ring.receipt.quietEnd'));
      }
      case 'home':
        await bridge.desktop.action('resetPosition');
        await bridge.desktop.action('resetBoxes');
        return CLOSE;
      case 'roam':
        await bridge.desktop.action('freeRoam');
        return receipt(t(state?.freeRoam ? 'surfaces:ring.receipt.roamOff' : 'surfaces:ring.receipt.roamOn'));
      case 'framing':
        await bridge.desktop.action('framing');
        return receipt(t(state?.framing === 'bust' ? 'surfaces:ring.receipt.fullBody' : 'surfaces:ring.receipt.bust'));
      case 'adjustCamera':
        await bridge.desktop.action('adjustCamera');
        return CLOSE;
      case 'gift':
        await bridge.desktop.action('gift');
        return CLOSE;
      case 'stop':
        await bridge.desktop.action('stopPlay');
        return receipt(t('surfaces:ring.receipt.stopped'));
      case 'dance':
      case 'playlist': {
        if (item.play !== undefined) {
          await bridge.avatar.playAction(item.play, 1);
          return CLOSE;
        }
        // The list plays on from this dance with its own loop setting.
        const r = await bridge.avatar.playPlaylist({ start: item.start ?? 0 });
        return r.ok ? CLOSE : receipt(t('surfaces:ring.receipt.danceFailed', { name: item.label, reason: t(r.reason === 'empty' ? 'surfaces:ring.receipt.notInSetlist' : 'surfaces:ring.receipt.noResponse') }), 'danger');
      }
      case 'pose':
        await bridge.desktop.action('pose', item.pose ?? undefined);
        return CLOSE;
    }
  } catch (e) {
    // 免打扰 and 开会 are agentd's own replies; the rest went through native.
    const f = e instanceof AgentdCallError ? e : { status: 0, ...bridgeFailure(e) };
    const reason = f.code === 'plugin_off' ? i18next.t('surfaces:quickInput.pluginOff') : failureText(f).text;
    return receipt(i18next.t('surfaces:ring.receipt.failed', { name: item.label, reason }), 'danger');
  }
}
