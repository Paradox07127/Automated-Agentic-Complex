import { useTranslation } from 'react-i18next';
import i18next from '../../../i18n';
import { gapBand } from './chainPath';
import type { Candidate } from './chainEdit';
import { shortName, type GraphClip } from './graph';
import type { Ghost } from './joints';
import { Stepper, WhiteCapsule } from '../../../ui/game';
import styles from './Edit.module.css';

export interface CandidatesProps {
  /** The picked segment; null before one is picked. */
  index: number | null;
  clip: string | null;
  loop: boolean;
  /** The hold shown on a loop, in seconds. */
  hold: number | null | undefined;
  /** Clips that fit the picked segment, nearest first. */
  options: Candidate[];
  /** Clips of any group within 8 cm of where the chain is left. */
  ghosts: Ghost[];
  clipOf: (clip: string) => GraphClip | undefined;
  lock: string | null;
  onReplace: (clip: string) => void;
  onInsert: (clip: string) => void;
  /** Inserts `clip` at `index` of the chain (a ghost after the segment it follows). */
  onInsertAt: (index: number, clip: string) => void;
  onHold: (seconds: number) => void;
}

const cm = (gap: number | null | undefined) => (gap == null ? i18next.t('motions:shared.unmeasured') : String(gap));
function lenText(c: GraphClip | undefined): string {
  if (c?.length_s == null) return '';
  const time = `${Math.round(c.length_s * 100) / 100} s`;
  return c.loop ? i18next.t('motions:shared.loopTime', { time }) : time;
}

function Gap({ gap }: { gap: number | null | undefined }) {
  return <span data-band={gapBand(gap ?? null)}>{cm(gap)}</span>;
}

/** 改结构：选中段的候选（同站姿、同姿势族，按衔接排），换成或在此前插入；循环段的保持秒数；末尾是 8 cm 内能接上的任何片段。 */
export function Candidates(p: CandidatesProps) {
  const { t } = useTranslation('motions');
  const off = p.lock != null;
  const name = p.clip ? shortName(p.clip) : '';
  return (
    <div className={styles.cands} data-candidates="">
      {p.index == null || p.clip == null ? (
        <p className={styles.pickHint}>{p.ghosts.length > 0 ? t('candidates.endHint') : t('candidates.noGhostHint')}</p>
      ) : (
        <>
          <div className={styles.h}>
            <b>{t('candidates.head', { n: p.index + 1 })}</b>
            <span className={styles.opt}>{t('candidates.meta', { count: p.options.length })}</span>
            <span className={styles.sp} />
            {p.loop && (
              <span className={styles.hold}>
                {t('candidates.hold')}
                <Stepper label={t('candidates.holdLabel', { name })} value={p.hold ?? 0} min={0} max={600} step={0.5} big={2} digits={1} disabled={off} onChange={p.onHold} />s
              </span>
            )}
          </div>
          {p.options.length === 0 && <p className={styles.pickHint}>{t('candidates.noOptions')}</p>}
          <ul className={styles.list} aria-label={t('candidates.listLabel', { name })}>
            {p.options.map((o) => (
              <li key={o.clip} className={styles.cand} data-cand={o.clip}>
                <span className={styles.c} title={o.clip}>
                  {shortName(o.clip)}
                </span>
                <span className={styles.g}>
                  {t('candidates.before')} <Gap gap={o.before} />
                  {o.after !== undefined && (
                    <>
                      {` │ ${t('candidates.after')} `}
                      <Gap gap={o.after} />
                    </>
                  )}{' '}
                  cm
                </span>
                <span className={styles.l}>{lenText(p.clipOf(o.clip))}</span>
                <span className={styles.sp} />
                <WhiteCapsule label={t('candidates.replace')} icon="sync" size="sm" disabled={off} onClick={() => p.onReplace(o.clip)} />
                <WhiteCapsule label={t('candidates.insertBefore')} icon="plus" size="sm" disabled={off} onClick={() => p.onInsert(o.clip)} />
              </li>
            ))}
          </ul>
        </>
      )}
      {p.ghosts.length > 0 && (
        <>
          <div className={styles.h}>
            <b>{t('candidates.ghostsHead')}</b>
          </div>
          <ul className={styles.list} aria-label={t('candidates.ghostsLabel')}>
            {p.ghosts.map((x) => (
              <li key={x.clip} className={styles.cand} data-ghost={x.clip}>
                <span className={styles.c} title={x.clip}>
                  {shortName(x.clip)}
                </span>
                <span className={styles.g}>
                  {t('candidates.ghostAt', { n: x.at + 1 })} │ <Gap gap={x.gap} /> cm
                </span>
                <span className={styles.l}>{lenText(p.clipOf(x.clip))}</span>
                <span className={styles.sp} />
                <WhiteCapsule label={t('candidates.insertAfter')} icon="plus" size="sm" disabled={off} onClick={() => p.onInsertAt(x.at + 1, x.clip)} />
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
