import { useId, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import '../../i18n';
import type { VisualStateKey } from '../../domain/states';
import { stateVisual } from '../../domain/status';
import { Icon, type IconName } from '../Icon';
import { MicroLabel } from './Marks';
import { StateStrip } from './StateStrip';
import styles from './StationCard.module.css';

/** 工位卡（游戏设备面板缩小版） */
export interface StationCardProps {
  no: string;
  micro: string;
  icon: IconName;
  name: string;
  /** 大数；没有时写「—」 */
  value: ReactNode;
  unit?: string;
  note?: ReactNode;
  sub?: ReactNode;
  state: VisualStateKey;
  stateLabel?: string;
  why?: string;
  selected?: boolean;
  tab?: boolean;
  compact?: boolean;
  onSelect: () => void;
}

/** Text in a flex box clips mid-glyph; in this span it ends in an ellipsis instead. */
const clip = (x: ReactNode) => (typeof x === 'string' ? <span className={styles.clip}>{x}</span> : x);

export function StationCard({ no, micro, icon, name, value, unit, note, sub, state, stateLabel, why, selected = false, tab, compact, onSelect }: StationCardProps) {
  const { t } = useTranslation('game');
  const word = stateLabel ?? stateVisual(state).label;
  const id = useId();
  return (
    <button
      type="button"
      className={styles.card}
      data-stub="StationCard"
      data-compact={compact || undefined}
      role={tab ? 'tab' : undefined}
      aria-selected={tab ? selected : undefined}
      aria-pressed={tab ? undefined : selected}
      aria-label={why != null ? t('stationCard.labelWhy', { name, state: word, why }) : t('stationCard.label', { name, state: word })}
      // The label replaces the card's text, so the figure and the sub line come back as its description.
      aria-describedby={`${id}-big ${id}-sub`}
      onClick={onSelect}
    >
      <span className={styles.no}>
        {no}
        <MicroLabel>{micro}</MicroLabel>
      </span>
      <span className={styles.icon} aria-hidden="true">
        <Icon name={icon} size={compact ? 20 : 24} />
      </span>
      <span className={styles.name}>{name}</span>
      <span id={`${id}-big`} className={styles.big}>
        <b className="num">
          {value}
          {unit && <em>{unit}</em>}
        </b>
        {note != null && <small>{clip(note)}</small>}
      </span>
      <span ref={(el) => void (el && (el.title = el.textContent))} id={`${id}-sub`} className={styles.sub}>{clip(sub)}</span>
      <span className={styles.strip}>
        <StateStrip state={state} label={stateLabel} why={why} />
      </span>
    </button>
  );
}
