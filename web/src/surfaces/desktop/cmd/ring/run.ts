// Carries out one wheel item (or one of the console's switches) through the bridge; every item ends in a closed panel or a receipt.
import type { DesktopState, AgenticComplexBridge } from '../../../../bridge';
import { formatClock, type Severity } from '../../../../domain';
import { failureText } from '../../../../domain/errorText';
import i18next from '../../../../i18n';
import { navRoute, type NavTarget } from '../../../../shell/nav';
import type { CmdActionId, CmdLevel } from '../actions';

export type Outcome = { kind: 'close' } | { kind: 'receipt'; text: string; tone: Severity };

/** A wheel item that runs (展示, 动作, 舞蹈 and 姿态 open a level instead), or one of the console's switches. */
export interface RunItem {
  id: Exclude<CmdActionId, CmdLevel> | 'hide' | 'show' | 'pass';
  label: string;
  to?: NavTarget;
  /** A dance's, or 播放歌单's, index in her saved setlist. */
  start?: number;
  /** A dance outside her setlist: its action id. */
  play?: string;
  /** A pose's row id, null for 自动. */
  pose?: string | null;
}

export interface RunContext {
  bridge: AgenticComplexBridge;
  state: DesktopState | null;
  now: () => number;
}

const MINUTE = 60_000;
const CLOSE: Outcome = { kind: 'close' };
const receipt = (text: string, tone: Severity = 'success'): Outcome => ({ kind: 'receipt', text, tone });

/** The `{code, detail}` a rejected bridge op carries. */
function failure(e: unknown): string {
  const err = e as { code?: unknown; detail?: unknown } | null;
  const code = typeof err?.code === 'string' ? err.code : null;
  const detail = typeof err?.detail === 'string' ? err.detail : null;
  return failureText({ status: 0, code, detail }).text;
}

export async function runCmdAction(item: RunItem, { bridge, state, now }: RunContext): Promise<Outcome> {
  const keys = state?.hotkeys ?? {};
  const t = i18next.t;
  try {
    switch (item.id) {
      case 'goChat':
      case 'goCharacter':
      case 'goMmd':
      case 'goGenerate':
      case 'goMocap':
        if (item.to) bridge.window.openMain(navRoute(item.to));
        return CLOSE;
      case 'show':
        await bridge.desktop.action('show');
        return CLOSE;
      case 'hide': {
        await bridge.desktop.action('hide');
        const time = formatClock(now() + 30 * MINUTE);
        return receipt(keys.hk_hide ? t('surfaces:ring.receipt.hiddenKey', { time, key: keys.hk_hide }) : t('surfaces:ring.receipt.hidden', { time }));
      }
      case 'pass':
        await bridge.desktop.action('clickThroughAll');
        return receipt(state?.clickThroughAll ? t('surfaces:ring.receipt.passOff') : keys.hk_pass ? t('surfaces:ring.receipt.passOnKey', { key: keys.hk_pass }) : t('surfaces:ring.receipt.passOn'));
      case 'quickInput':
        await bridge.desktop.action('quickInput');
        return CLOSE;
      case 'photo':
        await bridge.desktop.action('photo');
        return CLOSE;
      case 'resize':
        await bridge.desktop.action('resize');
        return CLOSE;
      case 'quiet':
        await bridge.desktop.action('quiet');
        return receipt(t('surfaces:ring.receipt.quietOn', { time: formatClock(now() + 30 * MINUTE) }));
      case 'quietEnd':
        await bridge.desktop.action('quietEnd');
        return receipt(t('surfaces:ring.receipt.quietEnd'));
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
    return receipt(i18next.t('surfaces:ring.receipt.failed', { name: item.label, reason: failure(e) }), 'danger');
  }
}
