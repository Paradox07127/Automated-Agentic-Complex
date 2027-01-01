import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import type { ChainEdit } from '../../../bridge';
import { IconBtn, Pill, Row, Select } from '../../../ui';
import { Canvas, revealView, useKept, type CanvasLegendItem, type CanvasPoint, type CanvasView } from '../../../ui/canvas';
import { GraphInspector, MAX_ENTRIES, type EditorCtx } from './GraphInspector';
import { DRAG_TYPE, GraphLibrary } from './GraphLibrary';
import { canvasOf } from './GraphNodes';
import { GraphTimeline } from './GraphTimeline';
import type { Junction } from './joints';
import { layoutView, triggerName, viewsOf, type GraphRef } from './layout';
import { libraryItems, type LibraryItem } from './library';
import { refusal } from './pools';
import { withValue, type useGraphEdit } from './useGraphEdit';
import styles from './MotionGraph.module.css';

const NO_POSITIONS: Record<string, CanvasPoint> = {};
const HOME_VIEW: CanvasView = { x: 12, y: 0, zoom: 1 };

/** What either view of the editor shares with its top bar. */
export interface ViewProps {
  c: EditorCtx;
  /** Names the motion 桌面试播 plays. */
  onChain: (chain: string | null) => void;
  /** What Esc does before it leaves the editor; null for nothing. */
  esc: RefObject<(() => void) | null>;
}

interface WiringViewProps extends ViewProps {
  save: ReturnType<typeof useGraphEdit>;
  /** The motion it opens on. */
  start: string | null;
  checking: boolean;
  onChecking: (on: boolean) => void;
  problems: { chain: string; j: Junction }[];
  /** How many joints have no fault. */
  fine: number;
  /** The top bar's place for what only this view has. */
  bar: HTMLElement | null;
}

/** Her motions as blocks and wires, with the clip library, the timeline and the inspector. */
export function WiringView({ c, onChain, esc, save, start, checking, onChecking, problems, fine, bar }: WiringViewProps) {
  const { t } = useTranslation('motions');
  const { g, ix, pools, over, lock, nameOf, entriesOf, chainOn, toast } = c;
  const views = useMemo(() => viewsOf(g, ix, pools), [g, ix, pools]);
  const firstView = pools.find((x) => x.kind === 'tier')?.group ?? views[0]?.id ?? '';
  const [view, setView] = useState(() => (start && ix.clips.get(start)?.group) || firstView);
  const [sel, setSel] = useState<string | null>(null);
  const [wire, setWire] = useState<string | null>(null);
  const [cam, setCam] = useState<CanvasView>(HOME_VIEW);
  const [positions, setPositions] = useKept<Record<string, Record<string, CanvasPoint>>>(`ef.graph.places.${g.character}`, {});
  const cvRef = useRef<HTMLDivElement>(null);

  const layoutFor = (v: string) => layoutView(g, ix, pools, v, entriesOf);
  // The graph shows which chains a trigger draws, not how often, and which are off: a dragged weight draws it no more.
  const listed = JSON.stringify(pools.map((p) => entriesOf(p).map((e) => e.clip)));
  const offs = JSON.stringify(Object.keys(g.chains).filter((k) => !chainOn(k)));
  const laid = useMemo(() => layoutFor(view), [g, ix, pools, view, listed]);
  const placed = positions[view] ?? NO_POSITIONS;
  const picked = laid.nodes.find((n) => n.id === sel) ?? null;
  const pickedWire = laid.wires.find((w) => `${w.from}>${w.to}` === wire) ?? null;
  const chainOfSel = picked
    ? 'chain' in picked.ref
      ? picked.ref.chain
      : picked.ref.kind === 'trigger'
        ? (entriesOf(picked.ref.pool).find((e) => g.chains[e.clip])?.clip ?? null)
        : null
    : (pickedWire?.chain ?? null);

  esc.current = pickedWire ? () => setWire(null) : null;
  useEffect(() => onChain(chainOfSel), [chainOfSel]);

  const text = { ix, nameOf, chainOn };
  const drawn = useMemo(() => {
    const c = canvasOf(laid, text, chainOfSel);
    return { ...c, nodes: c.nodes.map((n) => ({ ...n, ...placed[n.id] })) };
  }, [laid, placed, chainOfSel, offs]);

  const show = (v: string, pick: (ref: GraphRef) => boolean) => {
    const target = layoutFor(v).nodes.find((n) => pick(n.ref));
    const from = v === view ? cam : HOME_VIEW;
    if (v !== view) setView(v);
    if (target && cvRef.current) {
      const box = { x: target.x, y: target.y, w: target.w, h: target.h, ...positions[v]?.[target.id] };
      setCam(revealView(from, box, { w: cvRef.current.clientWidth, h: cvRef.current.clientHeight }));
    } else setCam(from);
    setSel(target?.id ?? null);
    setWire(null);
  };
  const viewOfChain = (chain: string) => ix.clips.get(chain)?.group ?? view;
  const chainView = (chain: string) => (laid.nodes.some((n) => n.ref.kind === 'seg' && n.ref.chain === chain) ? view : viewOfChain(chain));

  /** The segment an edit under way puts in, shown once the graph has it. */
  const placing = useRef<{ chain: string; index: number } | null>(null);
  useLayoutEffect(() => {
    if (start) show(view, (r) => r.kind === 'seg' && r.chain === start && r.index === 0);
  }, []);
  useEffect(() => {
    const p = placing.current;
    placing.current = null;
    if (p) show(chainView(p.chain), (r) => r.kind === 'seg' && r.chain === p.chain && r.index === p.index);
  }, [g]);
  const edit = async (e: ChainEdit, mark?: null) => {
    if (e.op === 'set') return save.edit(e);
    // chain_edit rewrites links by clip: a clip the chain already plays would splice it into another chain.
    if (g.chains[e.chain]!.some((s) => s.clip === e.clip)) {
      toast(t('graph.inChain', { name: nameOf(e.clip) }), { severity: 'warning' });
      return false;
    }
    if (!save.busy) placing.current = { chain: e.chain, index: e.index };
    const saved = await save.edit(e, mark);
    if (!saved && !save.busy) placing.current = null;
    return saved;
  };
  const insert = (chain: string, index: number, clip: string) => void edit({ op: 'insert', chain, index, clip }, null);

  const place = (item: LibraryItem, target: GraphRef | null) => {
    if (item.pool) return show(item.pool.group, (r) => r.kind === 'trigger' && r.pool.key === item.pool!.key);
    if (item.group === 'pose') {
      const isBase = (r: GraphRef) => r.kind === 'base' && r.base.clip === item.id;
      const at = [view, ...views.map((x) => x.id)].find((v) => layoutFor(v).nodes.some((n) => isBase(n.ref)));
      if (at == null) return toast(t('graph.notInView', { name: item.name }), { severity: 'warning' });
      return show(at, isBase);
    }
    if (lock) return toast(lock, { severity: 'warning' });
    const clip = item.id;
    if (target?.kind === 'gap' || target?.kind === 'seg') {
      if (target.index === 0) return toast(t('reasons.bad_index'), { severity: 'warning' });
      return insert(target.chain, target.index, clip);
    }
    if (target?.kind === 'back') return insert(target.chain, laid.nodes.filter((n) => n.ref.kind === 'seg' && n.ref.chain === target.chain).length, clip);
    if (target?.kind === 'trigger') {
      const pool = target.pool;
      const entries = entriesOf(pool);
      if (pool.locked) return toast(pool.locked, { severity: 'warning' });
      if (!g.chains[clip]) return toast(t('graph.notChainStart', { name: item.name }), { severity: 'warning' });
      if (entries.some((e) => e.clip === clip)) return toast(t('graph.already', { name: item.name, pool: triggerName(pool) }), { severity: 'warning' });
      if (entries.length >= MAX_ENTRIES) return toast(t('shared.poolFull', { max: MAX_ENTRIES }), { severity: 'warning' });
      const why = refusal(g, ix, pool, clip);
      if (why !== null) return toast(t('graph.wontPlay', { name: item.name, pool: triggerName(pool), reason: why }), { severity: 'warning' });
      return save.change(null, withValue(over, 'pools', pool.key, [...entries, { clip, weight: 1 }]));
    }
    toast(t('graph.pickTarget'), { severity: 'warning' });
  };

  const drop = (p: CanvasPoint, data: DataTransfer) => {
    const item = library.find((x) => x.id === data.getData(DRAG_TYPE));
    if (!item) return;
    // The last drawn lies on top.
    const under = drawn.nodes.findLast((n) => p.x >= n.x && p.x <= n.x + n.w && p.y >= n.y && p.y <= n.y + n.h);
    place(item, laid.nodes.find((n) => n.id === under?.id)?.ref ?? null);
  };

  const library = useMemo(() => libraryItems(g, ix, pools), [g, ix, pools]);

  const legend: CanvasLegendItem[] = [
    { mark: 'blue', label: t('loop.stance.stand') },
    { mark: 'green', label: t('loop.stance.sit') },
    { mark: 'violet', label: t('loop.stance.floor') },
    { mark: 'trigger', label: t('graph.trigger') },
    { mark: 'lit', tone: 'blue', label: t('graph.legend.joined'), sep: true },
    { mark: 'hard', label: t('graph.legend.hard') },
    { mark: 'missing', label: t('graph.gap') },
    { mark: 'lock', label: t('graph.origin.game'), sep: true },
  ];
  const count = (fault: Junction['fault']) => problems.filter((x) => x.j.fault === fault).length;
  const jump = (chain: string, j: Junction) =>
    show(viewOfChain(chain), (r) =>
      j.fault === 'gap'
        ? r.kind === 'gap' && r.chain === chain && r.junction.from === j.from && r.junction.to === j.to
        : r.kind === 'seg' && r.chain === chain && r.seg.clip === (j.where === 'exit' ? j.from : j.to),
    );

  return (
    <>
      {bar && createPortal(
        <Select
          look="dark"
          label={t('graph.viewLabel')}
          value={view}
          options={views.map((x) => ({ value: x.id, label: x.title }))}
          onChange={(v) => {
            setView(v);
            setSel(null);
            setWire(null);
            setCam(HOME_VIEW);
          }}
        />,
        bar,
      )}
      <GraphLibrary items={library} onPick={(x) => place(x, picked?.ref ?? null)} />
      <div ref={cvRef} className={styles.cv}>
        <Canvas
          label={t('graph.canvas')}
          nodes={drawn.nodes}
          wires={drawn.wires}
          groups={drawn.groups}
          view={cam}
          onView={setCam}
          selected={sel}
          onSelect={(x) => {
            setSel(x);
            if (x) {
              setWire(null);
              onChecking(false);
            }
          }}
          selectedWire={pickedWire ? wire : null}
          onSelectWire={(w) => {
            setWire(w);
            if (w) {
              setSel(null);
              onChecking(false);
            }
          }}
          onDropItem={drop}
          onMove={(m) => setPositions({ ...positions, [view]: { ...placed, ...m } })}
          onArrange={() => setPositions({ ...positions, [view]: NO_POSITIONS })}
          legend={legend}
          look="editor"
        />
      </div>
      <GraphTimeline character={g.character} g={g} ix={ix} blends={over.blend_in} chain={chainOfSel} picked={picked?.ref ?? null} nameOf={nameOf} blocked={lock} toast={toast} />
      <aside className={styles.ins} aria-label={t('graph.inspector')}>
        {checking ? (
          <div data-check-list="">
            <div className={styles.chkHead}>
              <b>{t('graph.check')}</b>
              <small>{t('graph.checkSum', { gaps: count('gap'), hard: count('hard') })}</small>
              <IconBtn icon="close" size="sm" label={t('graph.closeCheck')} onClick={() => onChecking(false)} />
            </div>
            <div className={styles.list}>
              {problems.map(({ chain, j }, i) => {
                const title = `${nameOf(j.from)} → ${nameOf(j.to)}`;
                const sub = j.fault === 'hard' ? t('graph.hardSub', { gap: Math.round(j.gap! * 10) / 10 }) : t('graph.gapSub');
                return (
                  <Row
                    key={i}
                    height="compact"
                    title={title}
                    sub={sub}
                    tip={`${title}\n${sub}`}
                    badge={<Pill tone={j.fault === 'hard' ? 'warn' : 'danger'}>{t(`graph.sev.${j.fault!}`)}</Pill>}
                    attention={j.fault === 'gap'}
                    onClick={() => jump(chain, j)}
                    data-problem={j.fault}
                  />
                );
              })}
            </div>
            <p className={styles.ok}>{t('graph.fine', { count: fine })}</p>
          </div>
        ) : (
          <GraphInspector c={{ ...c, edit }} sel={picked?.ref ?? null} wire={pickedWire} />
        )}
      </aside>
    </>
  );
}
