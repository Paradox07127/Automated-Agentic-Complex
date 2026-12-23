import { useLayoutEffect, useRef } from 'react';
import { gameClips } from '../../design/gameClips.generated';
import { Icon } from '../../ui';
import { startClip } from '../../ui/fx/ToggleClip';
import { KitGlyph, type KitGlyphName } from '../../ui/game';
import styles from './RailCell.module.css';

/** 最右竖栏格（游戏 CharInfo 菜单格） */
interface RailCellProps {
  label: string;
  icon: KitGlyphName;
  current?: boolean;
  dormant?: string | undefined;
  onClick?: () => void;
}

export function RailCell({ label, icon, current = false, dormant, onClick }: RailCellProps) {
  const ref = useRef<HTMLButtonElement>(null);
  // charMenuSelectIn on the cell that becomes current (white plate slides out, icon and deco fade in); charMenuSelectOut on the one that stops being it.
  const was = useRef(current);
  useLayoutEffect(() => {
    if (was.current === current) return;
    was.current = current;
    startClip(current ? gameClips.charMenuSelectIn : gameClips.charMenuSelectOut, ref.current);
  }, [current]);

  return (
    <button ref={ref} type="button" className={styles.cell} data-stub="RailCell" aria-current={current ? 'page' : undefined} aria-description={dormant} title={dormant} data-dormant={dormant ? '' : undefined} onClick={onClick}>
      <span className={styles.plate} aria-hidden="true" />
      <span className={styles.light} aria-hidden="true" />
      <span className={styles.sel} data-g="plate" aria-hidden="true" />
      <span className={styles.band} data-g={current ? 'deco' : undefined} aria-hidden="true" />
      <span className={styles.ic} data-g={current ? 'icon' : undefined}>
        {dormant ? <Icon name="lock" size={20} /> : <KitGlyph name={icon} size={20} />}
      </span>
      <span className={styles.label} data-label="">{label}</span>
    </button>
  );
}
