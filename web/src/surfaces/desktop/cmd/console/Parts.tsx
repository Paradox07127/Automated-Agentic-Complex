import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { Btn } from '../../../../ui/Btn';
import type { Pt } from '../../../../ui/game';
import styles from './ConsoleSlot.module.css';

/** Corner radius of the popover's rounded shapes, in px. */
export const ROUND = 8;

/** The rectangle `l`,`t` to `r`,`b` with corners of radius `rad`, each corner traced in short steps. */
export function rounded(l: number, t: number, r: number, b: number, rad: number): Pt[] {
  const corners = [[r - rad, t + rad, -90], [r - rad, b - rad, 0], [l + rad, b - rad, 90], [l + rad, t + rad, 180]] as const;
  return corners.flatMap(([cx, cy, from]) =>
    Array.from({ length: 7 }, (_, i): Pt => {
      const a = ((from + i * 15) * Math.PI) / 180;
      return [cx + rad * Math.cos(a), cy + rad * Math.sin(a)];
    }),
  );
}

/** `pts` as a CSS `d` value, to reshape a shared slab from the popover's stylesheet. */
export const pathOf = (pts: readonly Pt[]) => `path("M${pts.map(([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`).join('L')}Z")`;

/** 退出's one step of confirmation, in place of the head row's title and keys; Escape or 取消 puts the row back. */
export function QuitAsk({ cancel, quit }: { cancel: () => void; quit: () => void }) {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  useEffect(() => {
    // Ahead of the panel's own Escape, which would close it.
    const escape = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      cancel();
    };
    window.addEventListener('keydown', escape, true);
    return () => window.removeEventListener('keydown', escape, true);
  }, [cancel]);
  return (
    <div className={styles.confirm} role="alertdialog" aria-label={t('console.quitConfirm')}>
      <span className={styles.ask}>{t('console.quitWarn')}</span>
      <Btn variant="secondary" size="xs" icon="close" onClick={cancel}>
        {t('common:actions.cancel')}
      </Btn>
      <Btn variant="danger" size="xs" icon="power" onClick={quit}>
        {t('console.quit')}
      </Btn>
    </div>
  );
}
