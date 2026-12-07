import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import type { PhotoOverlayState } from '../../bridge/photo';
import { revealText } from '../../bridge/platformText';
import { Btn } from '../../ui';
import { Shutter, useCapture } from './DeskPanel';
import panel from './DeskPanel.module.css';
import { useRegions } from './hooks/useRegions';
import styles from './PhotoRoot.module.css';

/** The bar's distance from her figure. */
const BAR_GAP = 12;

/** Centred under her, above her when that leaves the page, kept inside the page. */
function barPosition(anchor: PhotoOverlayState['anchor'], w: number, h: number) {
  let top = anchor.y + anchor.height + BAR_GAP;
  if (top + h > window.innerHeight) top = anchor.y - BAR_GAP - h;
  return {
    left: Math.min(Math.max(anchor.x + anchor.width / 2 - w / 2, 0), window.innerWidth - w),
    top: Math.min(Math.max(top, 0), window.innerHeight - h),
  };
}

/** `stack.html#/photo`: 拍照 in one small dark bar under her: the round shutter, the last result (已保存 with 拷贝 and the file
 *  manager, or why it failed) and 关闭. Native covers her screen with the page while it is open; Esc, 关闭 and a press outside
 *  the bar close it. */
export function PhotoRoot() {
  const { t } = useTranslation(['surfaces', 'common', 'plugins']);
  const ref = useRef<HTMLDivElement>(null);
  const bar = useRef<HTMLElement>(null);
  const [state, setState] = useState<PhotoOverlayState | null>(null);
  const [size, setSize] = useState({ w: 0, h: 0 });
  const { shot, take, clear } = useCapture(!state?.capture);
  // Each opening pushes a state and starts without a result.
  useEffect(
    () =>
      getBridge().photo.onState((s) => {
        setState(s);
        clear();
      }),
    [],
  );
  // The shell takes Esc itself once the panel has the keyboard; this covers the page when the key reaches it.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      void getBridge().photo.close();
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, []);
  useRegions(ref);
  useLayoutEffect(() => {
    const el = bar.current;
    if (el && (el.offsetWidth !== size.w || el.offsetHeight !== size.h)) setSize({ w: el.offsetWidth, h: el.offsetHeight });
  });

  if (!state) return <div ref={ref} className={styles.root} />;
  const off = !state.capture;
  const file = shot.file;
  return (
    <div ref={ref} className={styles.root} data-theme="dark">
      <section ref={bar} className={`${panel.panel} ${styles.bar}`} data-region aria-label={t('photo.title')} style={barPosition(state.anchor, size.w, size.h)}>
        <Shutter off={off} busy={shot.busy} onShoot={take} />
        <div className={styles.result} role="status">
          {file ? (
            <>
              <b title={file}>{t('photo.saved')}</b>
              <span className={styles.acts}>
                <Btn size="sm" variant="secondary" onClick={() => void getBridge().photo.copy().catch(() => {})}>
                  {t('photo.copy')}
                </Btn>
                <Btn size="sm" variant="secondary" onClick={() => void getBridge().photo.reveal().catch(() => {})}>
                  {revealText(t('photo.reveal'))}
                </Btn>
              </span>
            </>
          ) : (
            (shot.error ?? (off ? t('shared.noCapture') : null))
          )}
        </div>
        <Btn size="sm" variant="secondary" kbd="esc" onClick={() => void getBridge().photo.close()}>
          {t('common:actions.close')}
        </Btn>
      </section>
    </div>
  );
}
