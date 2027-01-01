import { useMemo, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { Figure } from '../../../features/character/figures';
import { MotionFigure } from '../../../features/character/MotionFigure';
import { Btn, Empty, IconBtn, SearchField, Select } from '../../../ui';
import { DarkRow } from '../../../ui/game';
import { useNear } from '../../../ui/useNear';
import { clipTitle } from './graph';
import { MAX_ENTRIES, type EditorCtx } from './GraphInspector';
import { sceneName } from './layout';
import { refusal, type Pool } from './pools';
import styles from './Scenes.module.css';

const KINDS = ['all', 'game', 'imported', 'generated', 'prop', 'seated'] as const;
type Kind = (typeof KINDS)[number];
/** The rows drawn with the list itself. */
const FIRST = 16;

interface MotionPickerProps {
  c: EditorCtx;
  pool: Pool;
  /** The motion whose place the picked one takes; null for one more. */
  swap: string | null;
  figureOf: (chain: string) => Figure | undefined;
  tried: string | null;
  /** Shows and plays it on the stage. */
  onTry: (chain: string) => void;
  onTake: (chain: string) => void;
  onClose: () => void;
  /** Where the stage stands under the tried row. */
  under: ReactNode;
}

/** The motions that can go into an occasion: a press plays one, its key takes it. */
export function MotionPicker({ c, pool, swap, figureOf, tried, onTry, onTake, onClose, under }: MotionPickerProps) {
  const { t } = useTranslation(['motions', 'common']);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState<Kind>('all');
  const have = c.entriesOf(pool);
  const all = useMemo(
    () =>
      Object.keys(c.g.chains).flatMap((chain) => {
        const clip = c.ix.clips.get(chain);
        if (!clip || clip.fixed) return [];
        const name = clipTitle(c.ix, chain);
        const is = { all: true, game: false, imported: false, generated: false, [clip.origin ?? 'game']: true, prop: clip.prop, seated: clip.stance?.start === 'sit' };
        return [{ chain, name, note: clip.note, is, text: [name, clip.note, ...clip.tags].join('\n').toLowerCase(), why: refusal(c.g, c.ix, pool, chain) }];
      }),
    [c.g, c.ix, pool],
  );
  const q = query.trim().toLowerCase();
  const rows = useMemo(() => {
    const found = all.filter((x) => x.is[kind] && x.text.includes(q)).map((x) => (have.some((e) => e.clip === x.chain) ? { ...x, why: t('scene.has') } : x));
    // What does not fit is named only to one who asks for it.
    return [...found.filter((x) => x.why === null), ...(q !== '' || kind !== 'all' ? found.filter((x) => x.why !== null) : [])];
  }, [all, kind, q, have, t]);
  const full = swap === null && have.length >= MAX_ENTRIES ? t('shared.poolFull', { max: MAX_ENTRIES }) : null;
  return (
    <section className={styles.main} aria-label={t('scene.put')} data-motion-picker="">
      <header className={styles.head}>
        <div>
          <h2>{swap === null ? t('scene.putInto', { name: sceneName(pool) }) : t('scene.swapOut', { name: clipTitle(c.ix, swap) })}</h2>
        </div>
        <IconBtn icon="close" label={t('scene.closePick')} onClick={onClose} />
      </header>
      <div className={styles.tools}>
        <SearchField label={t('scene.searchMotion')} placeholder={t('scene.searchMotion')} findKey value={query} onChange={setQuery} />
        <Select
          label={t('scene.kindLabel')}
          width="max-content"
          value={kind}
          options={KINDS.filter((k) => all.some((x) => x.is[k])).map((k) => ({ value: k, label: t(`scene.kind.${k}`) }))}
          onChange={(k) => setKind(k as Kind)}
        />
      </div>
      <div className={styles.scroll} role="list" aria-label={t('scene.put')}>
        {rows.map((x, i) => (
          <PickRow key={x.chain} first={i < FIRST} keep={tried === x.chain} chain={x.chain} why={x.why}>
            {() => (
              <>
                <DarkRow
                  compact
                  lead={figureOf(x.chain) && <MotionFigure figure={figureOf(x.chain)!} size={30} />}
                  title={x.name}
                  sub={<span title={x.note}>{x.why ?? (c.chainOn(x.chain) ? x.note : t('scene.off'))}</span>}
                  selected={tried === x.chain}
                  onPress={x.why === null ? () => onTry(x.chain) : undefined}
                  end={
                    tried === x.chain && (
                      <Btn size="sm" variant="primary" tail={false} disabled={(c.lock ?? x.why ?? full) !== null} disabledReason={c.lock ?? x.why ?? full ?? undefined} onClick={() => onTake(x.chain)}>
                        {swap === null ? t('scene.putIn') : t('scene.swapIn')}
                      </Btn>
                    )
                  }
                />
                {tried === x.chain && under}
              </>
            )}
          </PickRow>
        ))}
        {rows.length === 0 && <Empty size="compact" title={t('scene.nothingFits')} />}
      </div>
    </section>
  );
}

/** `keep`: drawn wherever it is, as the stage stands under it. */
function PickRow({ first, keep, chain, why, children }: { first: boolean; keep: boolean; chain: string; why: string | null; children: () => ReactNode }) {
  const { ref, near } = useNear(first);
  return (
    <div ref={ref} role="listitem" className={styles.pick} data-pick={chain} data-off={why !== null || undefined}>
      {(near || keep) && children()}
    </div>
  );
}
