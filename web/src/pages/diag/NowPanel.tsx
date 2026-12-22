import { useTranslation } from 'react-i18next';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { labelTable } from '../../features/labelTable';
import i18next from '../../i18n';
import { isoToMsOrNull } from '../../domain/units';
import { navigate } from '../../shell/nav';
import { Btn, KV } from '../../ui';
import type { WireDiagState } from '../../domain/wire';
import { BEHAVIOR, stateWord } from '../../features/character/labels';
import { JUDGE_BACKEND } from './model';
import { ttsText } from '../../domain/voiceState';
import styles from './State.module.css';

/** server.py `_diag_voice` voice values. */
const VOICE: Readonly<Record<string, string>> = labelTable(
  ['idle', 'synthesizing', 'playing', 'playing_estimated', 'buffering', 'interrupted', 'unknown'] as const,
  (id) => (id === 'idle' ? i18next.t('common:status.idle') : i18next.t(`diag:now.voice.${id}`)),
);

/** spatial.py TICK_TYPES, the body behaviors /diag/state behavior.running lists. */
const SPATIAL: Readonly<Record<string, string>> = labelTable(
  ['idle', 'observe', 'short_walk', 'sit', 'hold_window_edge', 'climb_window_top'] as const,
  (id) => i18next.t(`diag:now.spatial.${id}`),
);

/** behavior.py CATEGORY_NAMES; proactive.focus.category is the wire identifier. */
const CATEGORY: Readonly<Record<string, string>> = labelTable(
  ['coding', 'terminal', 'browsing', 'assistant', 'files', 'reading', 'writing', 'media', 'meeting', 'game', 'other', 'canvas', 'remote_desktop', 'chat',
    'spreadsheet', 'system', 'video'] as const,
  (id) => i18next.t(`diag:now.category.${id}`),
);

export interface NowPanelProps {
  d: WireDiagState;
}

function speechFailed(f: NonNullable<WireDiagState['mouth_voice']['speech_failed']>): string {
  const at = isoToMsOrNull(f.at);
  const time = at != null ? formatClock(at, { seconds: true }) : null;
  const why = f.reason ? ttsText(f.reason) : null;
  if (time != null) return why != null ? i18next.t('diag:now.speechFailedAtWhy', { time, why }) : i18next.t('diag:now.speechFailedAt', { time });
  return why != null ? i18next.t('diag:now.speechFailedWhy', { why }) : i18next.t('diag:now.speechFailed');
}

/** 嘴和声音、身体、主动判断、会话和仪式 from their /diag/state blocks, one line each. */
export function NowPanel({ d }: NowPanelProps) {
  const { t } = useTranslation(['diag', 'common']);
  const mv = d.mouth_voice;
  const p = d.proactive;
  const next = isoToMsOrNull(p.next_judge_at);
  const sessions = d.sessions.sessions;
  const stale = sessions.filter((s) => s.stale).length;
  const running = d.behavior.running.map((r) => SPATIAL[r.type] ?? t('now.otherMotion')).join(i18next.t('appCommon:listSeparator'));
  const labels = d.character_state.labels;
  const mood = (labels?.mood && stateWord('mood', labels.mood)) || d.body.mood;
  return (
    <div className={styles.rows}>
      <KV
        items={[
          {
            key: t('now.voiceOutput'),
            value: [
              mv.mouth === 'busy' ? t('now.outputting') : t('common:status.idle'),
              mv.voice ? (VOICE[mv.voice] ?? mv.voice) : t('now.noVoice'),
              mv.muted ? t('shared.muted') : null,
              mv.avatar_visible ? null : t('now.avatarHidden'),
            ]
              .filter(Boolean)
              .join(' │ '),
          },
          ...(mv.speech_failed
            ? [
                {
                  key: t('now.lastOutputFailed'),
                  value: (
                    <>
                      {speechFailed(mv.speech_failed)}{' '}
                      <Btn size="sm" variant="text" go onClick={() => navigate({ page: 'settings', group: 'perm', item: 'tts' })}>
                        {t('common:actions.goToSettings')}
                      </Btn>
                    </>
                  ),
                },
              ]
            : []),
          {
            key: t('now.stateMotion'),
            value: [d.body.activity && (BEHAVIOR[d.body.activity] ?? t('now.otherMotion')), mood, running && t('now.runningList', { list: running })].filter(Boolean).join(' │ ') || null,
          },
          {
            key: t('now.judge'),
            value: [
              p.focus ? t('now.focus', { category: CATEGORY[p.focus.category] ?? t('now.category.other') }) : t('now.noFocus'),
              next != null ? t('now.nextJudge', { time: formatClock(next, { seconds: true }) }) : null,
              p.last_judge ? t('now.lastJudge', { backend: JUDGE_BACKEND[p.last_judge.backend] ?? t('now.otherBackend') }) : null,
              p.misses ? t('now.misses', { count: p.misses }) : null,
            ]
              .filter(Boolean)
              .join(' │ '),
          },
          {
            key: t('now.sessions'),
            value: sessions.length ? (stale ? t('now.sessionCountStale', { count: sessions.length, stale }) : t('now.sessionCount', { count: sessions.length })) : t('shared.none'),
          },
          { key: t('now.rituals'), value: t('now.ritualCounts', { pending: d.rituals.pending.length, today: d.rituals.today.length }) },
        ]}
      />
    </div>
  );
}
