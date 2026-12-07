import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { IconName } from '../../ui';
import { AlertTip, GameFrame, StationCard } from '../../ui/game';
import { StateGlyph } from '../../ui/game/StateGlyph';
import { stateVisual } from '../../domain/status';
import i18next from '../../i18n';
import { Belt, MergeBelt } from './Belt';
import { belts, phaseOf, type Phase, type StationId, type States } from './model';
import { useNarrow } from './narrow';
import styles from './Line.module.css';

export const NAME: Readonly<Record<StationId, { no: string; micro: string; icon: IconName }>> = {
  obs: { no: '01', micro: 'OBSERVE', icon: 'look' },
  interp: { no: '02', micro: 'INTERPRET', icon: 'kernel' },
  mem: { no: '03', micro: 'CONSOLIDATE', icon: 'data' },
  store: { no: '04', micro: 'MEMORY', icon: 'hub' },
};
export const stationName = (k: StationId) => i18next.t(`pipeline:station.${k}`);

/** What a station card shows besides its name and state. */
export interface CardRead {
  value: ReactNode;
  unit?: string;
  note?: ReactNode;
  sub?: ReactNode;
}

export interface LineProps {
  states: States;
  cards: Readonly<Record<StationId, CardRead>>;
  selected: StationId;
  onSelect: (k: StationId) => void;
  /** Belts that march: into 理解 while requests wait, into 整理 while a batch runs. */
  flow: { obs: boolean; mem: boolean };
  /** 后台断开：产线褪色、带子不走。 */
  stale: boolean;
  alert: { at: StationId; text: ReactNode; onClick: () => void } | null;
}

/** Shapes and words of the legend; 堵住 and 已暂停 drop out on a narrow window. */
const LEGEND: Array<[Phase, boolean]> = [
  ['run', false],
  ['idle', false],
  ['block', true],
  ['fail', false],
  ['pause', true],
];

function Legend() {
  return (
    <span className={styles.legend}>
      {LEGEND.map(([p, opt]) => (
        <span key={p} className={styles.sign} data-opt={opt || undefined}>
          <StateGlyph shape={stateVisual(phaseOf(p).key).shape} />
          {phaseOf(p).label}
        </span>
      ))}
    </span>
  );
}

/** 产线：观察 → 理解 → 整理 → 记忆库四个工位卡，中间是传送带；工位就是这页的选择器。 */
export function Line({ states, cards, selected, onSelect, flow, stale, alert }: LineProps) {
  const { t } = useTranslation('pipeline');
  const [b1, b2, b3] = belts(states, stale);
  const compact = useNarrow();
  const card = (k: StationId) => {
    const s = states[k];
    return (
      <div className={styles.cell} data-sel={selected === k || undefined} data-k={k}>
        <StationCard
          tab
          {...NAME[k]}
          name={stationName(k)}
          {...cards[k]}
          state={phaseOf(s.phase).key}
          stateLabel={phaseOf(s.phase).label}
          why={s.why ?? undefined}
          selected={selected === k}
          compact={compact}
          onSelect={() => onSelect(k)}
        />
        {alert?.at === k && (
          <span className={styles.alert} data-at={k}>
            <AlertTip label={t('line.alert', { name: stationName(k) })} pointAt={k === 'obs' ? '50cqw' : k === 'store' ? 'calc(100% - 50cqw)' : undefined} onClick={alert.onClick}>
              {alert.text}
            </AlertTip>
          </span>
        )}
      </div>
    );
  };
  return (
    <GameFrame title={t('line.title')} micro="OBSERVE → MEMORY / TODAY" label={t('line.title')}>
      <div className={styles.frame}>
        <div className={styles.head}>
          <span className={styles.rule} aria-hidden="true" />
          <Legend />
        </div>
        <div className={styles.row} role="tablist" aria-label={t('line.stations')} data-stale={stale || undefined}>
          {card('obs')}
          <Belt label={t('line.belt.requests')} flow={!stale && flow.obs} tone={b1} />
          {card('interp')}
          <MergeBelt flow={!stale && flow.mem} tone={b2} />
          {card('mem')}
          <Belt label={t('line.belt.writes')} flow={false} tone={b3} />
          {card('store')}
        </div>
      </div>
    </GameFrame>
  );
}
