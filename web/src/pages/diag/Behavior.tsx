import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { BracketMeter } from '../../charts';
import { useWidth } from '../../charts/useWidth';
import type { CharacterState, StatePoint } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { navigate } from '../../shell/nav';
import { Btn, Empty, SecHead, Skel } from '../../ui';
import { GameFrame, GameSeg, ReadoutPlate, StatusLamp, type ReadoutCell } from '../../ui/game';
import type { Beat } from './beats';
import { doing, stateWord } from '../../features/character/labels';
import i18next from '../../i18n';
import { attrName, causeName, signed, StateDecisionChart } from './StateDecisionChart';
import styles from './Behavior.module.css';

export type Range = 'today' | '24h';

interface BehaviorProps {
  /** undefined while the first read runs; null without a state (503 no_state). */
  state: CharacterState | null | undefined;
  log: StatePoint[];
  /** undefined until the decisions are read, and when their read failed. */
  beats: Beat[] | undefined;
  /** The decision read came back full: older ones in the window are left out. */
  capped: number | null;
  range: Range;
  onRange: (r: Range) => void;
  t0: number;
  now: number;
  /** Where the curves stop when agentd went away. */
  stoppedAt?: number | undefined;
  /** The character's host is not running: nothing is being done. */
  offline: boolean;
}

/** The plate's cells: energy, mood, engagement, what she does, and whether the state steers her behavior; `compact` (925) drops the words, the engagement meter and the link. */
function stateCells(s: CharacterState | null, offline: boolean, compact: boolean): ReadoutCell[] {
  const t = i18next.t;
  const size = compact ? 'mini' : 'sm';
  const word = (w: string) => (compact ? undefined : w);
  const on = s?.affects_behavior ?? false;
  const [energy, mood, engagement] = [t('diag:behavior.energy'), t('diag:behavior.mood'), t('diag:behavior.engagement')];
  return [
    s?.energy != null
      ? { label: energy, meter: <BracketMeter value={s.energy} max={1} tone="level" size={size} marks={[0.35]} readout="" label={energy} />, value: s.energy.toFixed(2), word: word(stateWord('energy', s.labels.energy)) }
      : { label: energy, value: '—' },
    s?.valence != null
      ? { label: mood, meter: <BracketMeter value={s.valence} max={0.6} center={s.baseline ?? 0} size={size} readout="" label={mood} />, value: signed(s.valence), word: word(stateWord('mood', s.labels.mood)) }
      : { label: mood, value: '—' },
    s?.engagement != null
      ? { label: engagement, meter: compact ? undefined : <BracketMeter value={s.engagement} max={1} tone="level" size={size} readout="" label={engagement} />, value: s.engagement.toFixed(2), word: word(stateWord('engagement', s.labels.engagement)) }
      : { label: engagement, value: '—' },
    { label: t('diag:behavior.activity'), word: <span className={styles.doing}>{(!offline && doing(s?.activity ?? null)) || '—'}</span> },
    {
      label: null,
      end: true,
      word: s ? (
        <span className={styles.aff}>
          <StatusLamp state={on ? 'ok' : 'idle'} label={on ? t('diag:behavior.affectsOn') : t('diag:behavior.affectsOff')} />
          {!compact && (
            <Btn size="sm" onClick={() => navigate({ page: 'settings', group: 'behavior', item: 'beh.mood' })}>
              {t('common:nav.settings')}
            </Btn>
          )}
        </span>
      ) : null,
    },
  ];
}

/** 行为：她现在的状态，精力与心情曲线和两条决策泳道同轴，旁边列出变化原因；点原因或决策固定光标。 */
export function Behavior(p: BehaviorProps) {
  const { t } = useTranslation('diag');
  const s = p.state;
  const latest = p.beats?.at(-1)?.at ?? null;
  const [picked, setPicked] = useState<number | null>(null);
  const pick = picked ?? latest;
  const causes = s?.causes ?? [];
  const micro = p.range === 'today' ? 'TODAY' : '24H';
  const today = p.range === 'today';
  const ranges = [
    { value: 'today', label: t('shared.today') },
    { value: '24h', label: t('behavior.range24h') },
  ];
  const frame = t('behavior.frame');
  // The 925 layout; the same limit as the page's container rules.
  const [root, width] = useWidth<HTMLDivElement>(1200);
  const compact = width < 1000;

  return (
    <div ref={root} className={styles.behavior}>
      {s === undefined ? (
        <Skel rows={1} shape="block" />
      ) : (
        <ReadoutPlate label={t('behavior.plate')} eyebrow="STATE CURRENT" cells={stateCells(s, p.offline, compact)} compact={compact} />
      )}
      <section className={styles.sec} aria-label={t('behavior.section')}>
        <SecHead
          title={t('behavior.section')}
          micro="STATE & DECISIONS"
          right={
            <span className={styles.headR}>
              <span className={styles.legend} aria-hidden="true">
                <span>
                  <i data-k="e" />
                  {t('behavior.energy')}
                </span>
                <span>
                  <i data-k="v" />
                  {t('behavior.mood')}
                </span>
                {!compact && (
                  <span>
                    <i data-k="c" />
                    {t('behavior.causes')}
                  </span>
                )}
              </span>
              <GameSeg size="sm" label={t('behavior.range')} value={p.range} options={ranges} onChange={(v) => p.onRange(v as Range)} />
            </span>
          }
        />
        <div className={styles.grid}>
          <GameFrame title={frame} micro={micro} foot={`AIC BEHAVIOR ${micro}`} label={frame}>
            {p.capped != null && <span className={styles.capped}>{t('behavior.capped', { count: p.capped })}</span>}
            {s === undefined ? (
              <div className={styles.chartSkel}>
                <Skel rows={1} shape="chart" />
              </div>
            ) : (
              <StateDecisionChart
                log={s ? p.log : []}
                causes={causes}
                beats={p.beats ?? []}
                t0={p.t0}
                t1={p.now}
                step={p.range === 'today' ? 3 : 4}
                stoppedAt={p.stoppedAt}
                noCurve={s ? undefined : t('behavior.noCurve')}
                noBeats={!p.beats ? undefined : today ? t('behavior.noBeatsToday') : t('behavior.noBeats24h')}
                pick={pick}
                onPick={setPicked}
                label={today ? t('behavior.chartToday') : t('behavior.chart24h')}
              />
            )}
          </GameFrame>
          <GameFrame title={t('behavior.causes')} micro={`LAST ${causes.length}`} label={t('behavior.causes')}>
            <div className={styles.causes}>
              {causes.length === 0 ? (
                <Empty size="compact" title={t('behavior.noCauses')} />
              ) : (
                <ol>
                  {causes.map((c) => (
                    <li key={`${c.at}${c.attr}`}>
                      <button type="button" aria-pressed={pick === c.at} onClick={() => setPicked(c.at)}>
                        <span className={styles.tm}>{formatClock(c.at)}</span>
                        <span className={styles.at}>
                          <span>{attrName(c)}</span>
                          <span aria-hidden="true">{attrName({ ...c, attr: c.attr === 'energy' ? 'valence' : 'energy' })}</span>
                        </span>
                        <span className={styles.cz}>{causeName(c)}</span>
                        <span className={styles.dl}>{signed(c.delta)}</span>
                      </button>
                    </li>
                  ))}
                </ol>
              )}
            </div>
          </GameFrame>
        </div>
      </section>
    </div>
  );
}
