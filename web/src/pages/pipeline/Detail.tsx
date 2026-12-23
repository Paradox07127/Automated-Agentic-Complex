import type { CSSProperties, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Empty, InfoTip, type IconName } from '../../ui';
import { Barcode, GameFrame, MicroLabel, ReadTick, StatusLamp, type ReadTickProps } from '../../ui/game';
import { NAME, stationName } from './Line';
import { phaseOf, type StationId, type StationState } from './model';
import { useNarrow } from './narrow';
import styles from './Detail.module.css';

export function DetailHead({ k, state }: { k: StationId; state: StationState }) {
  const { t } = useTranslation('pipeline');
  const n = NAME[k];
  const p = phaseOf(state.phase);
  return (
    <header className={styles.head} data-phase={state.phase}>
      <span className={styles.bars} aria-hidden="true">
        <i />
        <i />
      </span>
      <span className={styles.no}>
        <MicroLabel>{n.micro}</MicroLabel>
        <b className="num" aria-hidden="true">
          {n.no}
        </b>
      </span>
      <span className={styles.title}>
        <h2>{stationName(k)}</h2>
        <small>{t(`detail.desc.${k}`)}</small>
      </span>
      <span className={styles.state}>
        <StatusLamp state={p.key} label={`${p.label}${state.why ? ` │ ${state.why}` : ''}`} />
      </span>
      <span className={styles.band} aria-hidden="true">
        <MicroLabel>STATION // LOCAL ONLY</MicroLabel>
        <Barcode width={188} height={20} />
      </span>
    </header>
  );
}

export interface ReadCell extends Omit<ReadTickProps, 'size'> {
  opt?: boolean;
}

export function Reads({ cells }: { cells: readonly ReadCell[] }) {
  const narrow = useNarrow();
  return (
    <div className={styles.reads} style={{ '--n': cells.length, '--n-sm': cells.filter((c) => !c.opt).length } as CSSProperties}>
      {cells.map(({ opt, ...c }, i) => (
        <span key={i} className={styles.read} data-opt={opt || undefined}>
          <ReadTick size="lg" inline={narrow} {...c} />
        </span>
      ))}
    </div>
  );
}

export function Panel({ title, count, tip, micro, children }: { title: string; count?: number; tip?: string; micro?: string; children: ReactNode }) {
  return (
    <GameFrame
      label={title}
      micro={micro}
      title={
        <>
          {title}
          {count != null && <span className="num">{count}</span>}
        </>
      }
    >
      <div className={styles.panel}>
        {tip && (
          <span className={styles.tip}>
            <InfoTip>{tip}</InfoTip>
          </span>
        )}
        {children}
      </div>
    </GameFrame>
  );
}

export function None({ title, desc, icon, action }: { title: string; desc?: string; icon?: IconName; action?: ReactNode }) {
  return (
    <div className={styles.none}>
      <Empty title={title} desc={desc} icon={icon} action={action} />
    </div>
  );
}
