import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { MotionPoolEntry } from '../../../bridge';
import { useFigures, type Figure } from '../../../features/character/figures';
import { MotionFigure } from '../../../features/character/MotionFigure';
import { useMaxWidth } from '../../../shell/pageHooks';
import { Btn, Empty, IconBtn, SearchField, Select, Skel } from '../../../ui';
import { Menu, type MenuItem } from '../../../ui/Menu';
import { go } from '../Side';
import { clipTitle } from './graph';
import { MAX_ENTRIES, Mark, Often, Share, type EditorCtx } from './GraphInspector';
import { sceneLine, sceneName } from './layout';
import { MotionPicker } from './MotionPicker';
import { refusal, type Pool } from './pools';
import { SceneList, SCENES } from './SceneList';
import { SceneStage, type Run } from './SceneStage';
import { withValue } from './useGraphEdit';
import type { ViewProps } from './WiringView';
import styles from './Scenes.module.css';

/** What the user looks at in the occasions, kept while the wiring is open. */
export interface ScenePick {
  key: string | null;
  chain: string | null;
  /** The action still to be put into an occasion. */
  put: string | null;
}

interface SceneViewProps extends ViewProps {
  /** Her motions are being read again. */
  reading: boolean;
  pick: ScenePick;
  onPick: (p: ScenePick) => void;
  /** Shows the motion's wiring. */
  onWire: (chain: string) => void;
}

/** When she does what: the occasions, the motions of one, and the stage that plays them. */
export function SceneView({ c, onChain, esc, reading, pick, onPick, onWire }: SceneViewProps) {
  const { t } = useTranslation(['motions', 'common']);
  const narrow = useMaxWidth(1100);
  const figures = useFigures(c.g.character);
  const figureOf = (chain: string): Figure | undefined => figures[c.actionOf(chain)?.id ?? ''];
  const scenes = useMemo(() => {
    const by = new Map(c.pools.map((p) => [p.key, p]));
    const listed = c.g.pools.flatMap((p) => (p.scene === null ? [] : [by.get(p.key)!]));
    return SCENES.flatMap((s) => listed.filter((p) => p.scene === s));
  }, [c.g, c.pools]);
  const [query, setQuery] = useState('');
  /** The choice of a motion under way: for the place of `swap`, or for one more; `tried`: the one on the stage. */
  const [taking, setTaking] = useState<{ swap: string | null; tried: string | null } | null>(null);
  const [run, setRun] = useState<Run | null>(null);

  const pool = scenes.find((p) => p.key === pick.key) ?? scenes.find((p) => p.clips.length > 0) ?? scenes[0]!;
  const entries = c.entriesOf(pool);
  const asked = pick.put === null ? null : (Object.keys(c.g.chains).find((k) => c.actionOf(k)?.id === pick.put) ?? null);
  // An undo can take away the motion whose place was to be filled.
  if (taking?.swap != null && !entries.some((e) => e.clip === taking.swap)) setTaking(null);
  const chain = pick.put !== null ? asked : taking ? taking.tried : ((entries.find((e) => e.clip === pick.chain) ?? entries[0])?.clip ?? null);

  const open = (p: Pool, at: string | null) => {
    setTaking(null);
    setRun(null);
    onPick({ key: p.key, chain: at, put: null });
  };
  const closePick = () => {
    setTaking(null);
    setRun(null);
    onPick({ ...pick, put: null });
  };
  const put = (p: Pool, next: MotionPoolEntry[] | null) => c.change(`pools\n${p.key}`, withValue(c.over, 'pools', p.key, next));
  const add = (p: Pool, clip: string) => {
    put(p, [...c.entriesOf(p), { clip, weight: 1 }]);
    open(p, clip);
  };
  const take = (clip: string) => {
    if (taking?.swap == null) return add(pool, clip);
    put(pool, entries.map((e) => (e.clip === taking.swap ? { ...e, clip } : e)));
    open(pool, clip);
  };
  const play = (clip: string) => setRun(run?.chain === clip && !run.whole ? null : { chain: clip, whole: false });

  esc.current = taking || pick.put !== null ? closePick : null;
  useEffect(() => onChain(chain), [chain]);

  // The stage is one element moved between the side panel and the row it is under: a new one would load her again.
  const [host] = useState(() => Object.assign(document.createElement('div'), { className: styles.host }));
  const [place, setPlace] = useState(0);
  const slot = useCallback((el: HTMLDivElement | null) => {
    if (!el) return;
    el.append(host);
    setPlace((n) => n + 1);
    // The row it opens under comes into view with it, or the stage would not show her.
    el.closest('[role="listitem"]')?.scrollIntoView({ block: 'nearest' });
    host.querySelector('[data-preview-stage]')?.scrollIntoView({ block: 'nearest' });
  }, [host]);
  const under = narrow && <div ref={slot} className={styles.under} />;

  let main;
  if (pick.put !== null)
    main = (
      <section className={styles.main} aria-label={t('scene.put')} data-scene-ask="">
        <header className={styles.head}>
          <div>{asked !== null && <h2>{t('scene.where', { name: clipTitle(c.ix, asked) })}</h2>}</div>
          <IconBtn icon="close" label={t('scene.closePick')} onClick={closePick} />
        </header>
        <div className={styles.scroll}>
          {asked !== null ? (
            <SceneList
              c={c}
              scenes={scenes.filter((p) => !p.locked)}
              why={(p) =>
                c.entriesOf(p).some((e) => e.clip === asked) ? t('scene.has') : c.entriesOf(p).length >= MAX_ENTRIES ? t('shared.poolFull', { max: MAX_ENTRIES }) : (refusal(c.g, c.ix, p, asked) ?? c.lock)
              }
              onPick={(p) => add(p, asked)}
            />
          ) : reading ? (
            <Skel rows={6} label={t('settings.loading')} />
          ) : (
            <Empty size="compact" title={t('scene.unread')} />
          )}
        </div>
      </section>
    );
  else if (taking)
    main = (
      <MotionPicker
        key={pool.key}
        c={c}
        pool={pool}
        swap={taking.swap}
        figureOf={figureOf}
        tried={taking.tried}
        onTry={(k) => {
          setTaking({ ...taking, tried: k });
          play(k);
        }}
        onTake={take}
        onClose={closePick}
        under={under}
      />
    );
  else
    main = (
      <section className={styles.main} aria-label={sceneName(pool)} data-scene-motions={pool.key}>
        <header className={styles.head}>
          <div>
            {narrow ? (
              <Select
                look="dark"
                label={t('scene.scenes')}
                value={pool.key}
                options={scenes.map((p) => ({ value: p.key, label: `${t(`scene.group.${p.scene!}`)} · ${sceneName(p)}` }))}
                onChange={(k) => open(scenes.find((p) => p.key === k)!, null)}
              />
            ) : (
              <h2>{sceneName(pool)}</h2>
            )}
            <p>{sceneLine(pool)}</p>
          </div>
          {c.over.pools[pool.key] && !pool.locked && (
            <span className={styles.changed}>
              {t('scene.changed')}
              <Btn size="sm" disabled={c.lock !== null} disabledReason={c.lock ?? undefined} onClick={() => put(pool, null)}>
                {t('common:actions.resetToDefault')}
              </Btn>
            </span>
          )}
        </header>
        <Mark c={c} at={`pools\n${pool.key}`} />
        <div className={styles.scroll} role="list" aria-label={sceneName(pool)}>
          {entries.length === 0 && <Empty size="compact" title={t('scene.none')} />}
          {entries.map((e) => (
            <Card
              key={e.clip}
              c={c}
              pool={pool}
              clip={e.clip}
              figure={figureOf(e.clip)}
              selected={chain === e.clip}
              playing={run?.chain === e.clip && !run.whole}
              onSelect={() => {
                if (chain !== e.clip) setRun(null);
                onPick({ key: pool.key, chain: e.clip, put: null });
              }}
              onPlay={() => {
                onPick({ key: pool.key, chain: e.clip, put: null });
                play(e.clip);
              }}
              onSwap={() => {
                setRun(null);
                setTaking({ swap: e.clip, tried: null });
              }}
              onTakeOut={entries.length > 1 ? () => put(pool, entries.filter((x) => x.clip !== e.clip)) : null}
              onWire={() => onWire(e.clip)}
              under={chain === e.clip && under}
            />
          ))}
          {!pool.locked && (
            <div className={styles.keys}>
              <Btn
                size="sm"
                variant="primary"
                tail={false}
                icon="plus"
                disabled={c.lock !== null || entries.length >= MAX_ENTRIES}
                disabledReason={c.lock ?? t('shared.poolFull', { max: MAX_ENTRIES })}
                onClick={() => {
                  setRun(null);
                  setTaking({ swap: null, tried: null });
                }}
              >
                {t('scene.put')}
              </Btn>
              <Btn size="sm" icon="plus" onClick={() => go({ pane: 'generate' })}>
                {t('scene.make')}
              </Btn>
            </div>
          )}
        </div>
      </section>
    );
  return (
    <div className={styles.scenes} data-narrow={narrow || undefined}>
      {!narrow && pick.put === null && (
        <nav className={styles.nav} aria-label={t('scene.scenes')}>
          <div className={styles.find}>
            <SearchField label={t('scene.search')} placeholder={t('scene.search')} findKey={!taking} value={query} onChange={setQuery} />
          </div>
          <div className={styles.navList}>
            <SceneList c={c} scenes={scenes} query={query} selected={pool.key} onPick={open} />
          </div>
        </nav>
      )}
      {main}
      {!narrow && <div ref={slot} className={styles.stage} />}
      {createPortal(<SceneStage c={c} scene={pool.key} chain={chain} run={run} onRun={setRun} place={place} />, host)}
    </div>
  );
}

interface CardProps {
  c: EditorCtx;
  pool: Pool;
  clip: string;
  figure: Figure | undefined;
  selected: boolean;
  playing: boolean;
  onSelect: () => void;
  onPlay: () => void;
  onSwap: () => void;
  /** null: it is the last one. */
  onTakeOut: (() => void) | null;
  onWire: () => void;
  /** The stage, in a narrow window. */
  under: ReactNode;
}

function Card({ c, pool, clip, figure, selected, playing, onSelect, onPlay, onSwap, onTakeOut, onWire, under }: CardProps) {
  const { t } = useTranslation('motions');
  const meta = c.ix.clips.get(clip);
  const name = clipTitle(c.ix, clip);
  const action = c.actionOf(clip);
  const on = c.chainOn(clip);
  const own = meta?.origin === 'imported' || meta?.origin === 'generated' ? t(`graph.origin.${meta.origin}`) : '';
  const lock = c.lock ?? undefined;
  // What the user put in, another version of her package may lack.
  const gone = c.g.chains[clip] ? undefined : t('pool.refused.unknown_clip');
  const items: MenuItem[] = [
    ...(pool.locked
      ? []
      : [
          { kind: 'item', label: t('scene.swap'), icon: 'swap', disabled: lock != null, ...(lock != null && { reason: lock }), onSelect: onSwap } as const,
          {
            kind: 'item',
            label: t('scene.takeOut'),
            icon: 'del',
            desc: t('scene.takeOutWhat'),
            disabled: lock != null || onTakeOut === null,
            ...((lock != null || onTakeOut === null) && { reason: lock ?? t('settings.keepOne') }),
            onSelect: () => onTakeOut?.(),
          } as const,
        ]),
    ...(action && on
      ? [
          {
            kind: 'item',
            label: t('scene.turnOff'),
            icon: 'hidden',
            desc: t('scene.turnOffWhat'),
            disabled: lock != null || action.requiredReason != null,
            ...((lock != null || action.requiredReason != null) && { reason: lock ?? t('shared.required') }),
            onSelect: () => c.onSwitch(action, false),
          } as const,
        ]
      : []),
    { kind: 'item', label: t('scene.wire'), icon: 'hub', disabled: gone != null, ...(gone != null && { reason: gone }), onSelect: onWire },
  ];
  return (
    <div role="listitem" className={styles.card} data-entry={clip} data-on={selected || undefined} data-off={!on || undefined}>
      <button type="button" className={styles.face} aria-pressed={selected} onClick={onSelect}>
        <span className={styles.figure}>{figure && <MotionFigure figure={figure} size={56} />}</span>
        <span className={styles.text}>
          {name}
          <small>{on ? meta?.note || own : t('scene.off')}</small>
        </span>
      </button>
      {on && !pool.locked && (
        <div className={styles.often}>
          <Often c={c} pool={pool} clip={clip} />
        </div>
      )}
      <div className={styles.end}>
        {on ? (
          <IconBtn icon={playing ? 'stop' : 'play'} shape="round" label={playing ? t('graph.tl.stop') : t('scene.try', { name })} disabled={(lock ?? gone) != null} disabledReason={lock ?? gone} onClick={onPlay} />
        ) : (
          <Btn size="sm" disabled={lock != null} disabledReason={lock} onClick={() => c.onSwitch(action!, true)}>
            {t('scene.turnOn')}
          </Btn>
        )}
        {on && <Share c={c} pool={pool} clip={clip} />}
        <Menu look="dots" label={t('scene.more', { name })} align="right" items={items} />
      </div>
      <div className={styles.wrong}>{action && <Mark c={c} at={`switch\n${action.id}`} />}</div>
      {under}
    </div>
  );
}
