// The game's picture tutorial (CommonIntro): a page at a time, its picture over its title and words.
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { useOverlayFocus } from '../../../ui/Dialog';
import { guidePages, hud, type GuideMode } from './gameUi';
import s from './Tutorial.module.css';

export function Tutorial({ mode, onClose }: { mode: GuideMode; onClose: () => void }) {
  const { t } = useTranslation('play');
  const ref = useRef<HTMLElement>(null);
  const trap = useOverlayFocus(ref, onClose);
  const [pages, setPages] = useState<Awaited<ReturnType<typeof guidePages>> | null>(null);
  const [failed, setFailed] = useState(false);
  const [at, setAt] = useState(0);
  useEffect(() => {
    guidePages(mode).then(setPages, () => setFailed(true));
  }, [mode]);
  const page = pages?.[at];
  const turn = (to: number) => setAt(Math.max(0, Math.min(pages!.length - 1, to)));
  return (
    <div className={s.scrim} data-region>
      <section
        ref={ref}
        className={s.pop}
        role="dialog"
        aria-modal="true"
        aria-label={t('help.title')}
        onKeyDown={(e) => {
          if (pages && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) turn(at + (e.key === 'ArrowLeft' ? -1 : 1));
          trap(e);
        }}
      >
        <button type="button" className={s.close} aria-label={t('ddz.close')} title={t('ddz.close')} onClick={onClose}>
          <img src={hud('btn_common_return')} alt="" draggable={false} />
        </button>
        {failed && <p className={s.desc}>{t('artMissing')}</p>}
        {page && (
          <>
            <img key={page.image} className={s.picture} src={page.image} alt="" draggable={false} />
            <h2>{page.title}</h2>
            <p className={s.desc}>{page.desc}</p>
            <ol className={s.pages}>
              {pages!.map((p, i) => (
                <li key={p.image}>
                  <button type="button" aria-label={t('help.page', { n: i + 1 })} aria-current={i === at ? 'page' : undefined} onClick={() => setAt(i)} />
                </li>
              ))}
            </ol>
            {[-1, 1].map((step) => (
              <button
                key={step}
                type="button"
                className={s.arrow}
                data-side={step < 0 ? 'back' : 'next'}
                style={{ '--arrow': `url("${hud('btn_racingdungeonentry_arrow')}")` } as CSSProperties}
                aria-label={t(step < 0 ? 'help.back' : 'help.next')}
                // Not disabled: that would drop the keyboard's focus, and the arrow keys with it.
                aria-disabled={step < 0 ? at === 0 : at === pages!.length - 1}
                onClick={() => turn(at + step)}
              />
            ))}
          </>
        )}
      </section>
    </div>
  );
}
