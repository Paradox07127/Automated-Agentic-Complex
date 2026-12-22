// 动作编排: the current character's motion graph over the whole window. Triggers, stances and chains on a node canvas,
// the clip library on the left, the selection's settings on the right; 保存 sends the override set through
// avatar.motionOverrides and the structure edits through avatar.motionChain.
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge, type MotionOverrides, type MotionPoolEntry } from '../../../bridge';
import { motionGroups, type MotionGroups } from '../../../bridge/motionGroups';
import { EdgeDeco } from '../../../shell/EdgeDeco';
import type { ConfirmSpec, Toast } from '../../../shell/feedback';
import { Btn, CountBadge, ErrBar, Icon, IconBtn, Pill, Row, Select, Skel } from '../../../ui';
import { Canvas, revealView, type CanvasLegendItem, type CanvasPoint, type CanvasView } from '../../../ui/canvas';
import { pageKeysOff } from '../../../ui/overlay';
import { Diamond, RoundKey } from '../../../ui/game';
import { bridgeFailure } from '../../../domain/errorText';
import { failure } from '../api';
import { shellFailure } from '../labels';
import { go } from '../Side';
import { proposedSegs } from './chainEdit';
import { indexGraph, type GraphIndex } from './chainPath';
import { demo as slot } from './demoSlot';
import { blendsOf, chainOn, setPool, withEdit, type GraphDraft } from './draft';
import { chainRows, clipName, groupName, readGraph, type MotionGraph as Graph } from './graph';
import { GraphInspector, MAX_ENTRIES, type GraphCtx } from './GraphInspector';
import { DRAG_TYPE, GraphLibrary } from './GraphLibrary';
import { canvasOf } from './GraphNodes';
import { GraphTimeline } from './GraphTimeline';
import { layoutView, triggerName, viewsOf, type GraphNode, type GraphRef } from './layout';
import { libraryItems, type LibraryItem } from './library';
import { candidates, packEntries, poolsOf, type Pool } from './pools';
import { checkGraph, refusals, type GraphProblem } from './problems';
import { useGraphEdit } from './useGraphEdit';
import styles from './MotionGraph.module.css';

export interface MotionGraphProps {
  /** The host's current character. */
  character: string;
  name: string;
  /** The host is switching characters: writes pause. */
  switching: boolean;
  offline: boolean;
  toast: Toast;
  ask: (spec: ConfirmSpec) => void;
}

/** Read once per character: what changes them here sets or invalidates them; a return to the window reads them again. */
const KEPT = { staleTime: Infinity, refetchOnWindowFocus: 'always' } as const;
const NO_POSITIONS: Record<string, CanvasPoint> = {};
/** Each view opens at 100 % from its top-left, where the triggers are. */
const HOME_VIEW: CanvasView = { x: 12, y: 0, zoom: 1 };

export function MotionGraph(p: MotionGraphProps) {
  // Another character starts over: the draft and the selection belong to the one left.
  return <Reader key={p.character} {...p} />;
}

function Reader(p: MotionGraphProps) {
  const { t } = useTranslation('motions');
  const id = p.character;
  const graph = useQuery({ queryKey: ['character', 'motion-graph', id], queryFn: () => readGraph(id), enabled: id !== '', ...KEPT });
  const ov = useQuery({ queryKey: ['character', 'motion-overrides', id], queryFn: () => getBridge().avatar.motionOverrides.get(id), enabled: id !== '', ...KEPT });
  const groups = useQuery({ queryKey: ['character', 'motion-groups', id], queryFn: () => motionGroups(id), enabled: id !== '', ...KEPT });
  const back = <RoundKey kind="back" label={t('graph.back')} onClick={() => go({ pane: 'motion' })} />;
  const graphFailed = graph.isError && <ErrBar message={t('settings.readGraphFailed', { reason: failure(graph.error).text })} onRetry={() => void graph.refetch()} />;
  const ovFailed = ov.isError && <ErrBar message={t('settings.readOverridesFailed', { reason: shellFailure(ov.error) })} onRetry={() => void ov.refetch()} />;
  let body;
  if (id === '') body = <p className={styles.hint}>{t('graph.noCharacter')}</p>;
  else if (graph.data === null) body = <p className={styles.hint}>{t('settings.noGraph')}</p>;
  // A failed read again keeps the editor and its draft; the error shows over the inspector.
  else if (graph.data && ov.data) {
    const readError = (graphFailed || ovFailed) && <>{graphFailed}{ovFailed}</>;
    return <Editor {...p} g={graph.data} stored={ov.data} mg={groups.data} readError={readError} groupsError={groups.isError ? groups.error : null} onRetryGroups={() => void groups.refetch()} />;
  } else body = graphFailed || ovFailed || <Skel rows={6} label={t('settings.loading')} />;
  return (
    <section className={styles.root} aria-label={t('graph.title')} data-motion-graph="" data-theme="dark">
      <EdgeDeco />
      <div className={styles.top}>{back}</div>
      <div className={styles.wait}>{body}</div>
    </section>
  );
}

interface EditorProps extends MotionGraphProps {
  g: Graph;
  stored: MotionOverrides;
  mg: MotionGroups | undefined;
  readError: ReactNode;
  groupsError: unknown;
  onRetryGroups: () => void;
}

function Editor({ character: id, name, switching, offline, toast, ask, g, stored, mg, readError, groupsError, onRetryGroups }: EditorProps) {
  const { t } = useTranslation(['motions', 'common']);
  const qc = useQueryClient();
  const ix: GraphIndex = useMemo(() => indexGraph(g), [g]);
  const rows = useMemo(() => chainRows(g, ix), [g, ix]);
  const pools = useMemo(() => poolsOf(g, mg), [g, mg]);
  const views = useMemo(() => viewsOf(g, ix, pools), [g, ix, pools]);
  const firstView = pools.find((x) => x.kind === 'tier')?.group ?? views[0]?.id ?? '';
  const [view, setView] = useState(firstView);
  const [sel, setSel] = useState<string | null>(null);
  /** The selected wire, `from>to`. */
  const [wire, setWire] = useState<string | null>(null);
  const [side, setSide] = useState<'inspect' | 'check'>('inspect');
  const [cam, setCam] = useState<CanvasView>(HOME_VIEW);
  const [positions, setPositions] = useState<Record<string, Record<string, CanvasPoint>>>({});
  const [dropped, setDropped] = useState<ReadonlySet<string>>(() => new Set());
  const [noPlay, setNoPlay] = useState(false);
  const cvRef = useRef<HTMLDivElement>(null);
  const edit = useGraphEdit({
    character: id,
    stored,
    packageKey: g.package_key,
    rows,
    labelOf: (k) => labelOf(k),
    toast,
    ask,
    onStored: (o) => qc.setQueryData(['character', 'motion-overrides', id], o),
    onApplied: () => {
      void qc.invalidateQueries({ queryKey: ['character', 'motion-graph', id] });
      void qc.invalidateQueries({ queryKey: ['character', 'motion-groups', id] });
    },
    onRefused: () => setSide('check'),
    opened: slot.opened?.(stored),
  });
  const draft = edit.now;

  const labels = useMemo(() => new Map(rows.map((r) => [r.key, r.label])), [rows]);
  const labelOf = (k: string) => labels.get(k) ?? clipName(ix, k);
  const nameOf = (c: string) => clipName(ix, c);
  const groupTitle = (x: string) => groupName(g, x);
  const own = (pool: Pool) => (pool.key in draft.over.pools ? draft.over.pools[pool.key] : stored.pools[pool.key]) ?? null;
  const entriesOf = (pool: Pool): MotionPoolEntry[] => own(pool) ?? packEntries(pool);
  const on = chainOn(stored, draft);
  const blends = useMemo(() => blendsOf(stored, draft), [stored, draft]);
  const lock = offline ? t('shared.processNotRunning') : switching ? t('shared.switching') : edit.busy ? t('settings.saving') : null;

  const layoutFor = (v: string, d: GraphDraft) =>
    layoutView(g, ix, pools, v, d.edits, (pool) => (pool.key in d.over.pools ? d.over.pools[pool.key] : stored.pools[pool.key]) ?? packEntries(pool));
  const laid = useMemo(() => layoutFor(view, draft), [g, ix, pools, view, draft, stored]);
  const placed = positions[view] ?? NO_POSITIONS;
  const picked = laid.nodes.find((n) => n.id === sel) ?? null;
  const pickedWire = laid.wires.find((w) => `${w.from}>${w.to}` === wire) ?? null;
  /** The chain the selection belongs to, for 在桌面上试播 and the timeline. */
  const chainOfSel = picked
    ? picked.ref.kind === 'seg' || picked.ref.kind === 'gap' || picked.ref.kind === 'back'
      ? picked.ref.chain
      : picked.ref.kind === 'trigger'
        ? (entriesOf(picked.ref.pool).find((e) => g.chains[e.clip])?.clip ?? null)
        : null
    : (pickedWire?.chain ?? null);

  const text = { g, ix, labelOf, nameOf, groupTitle, chainOn: on };
  const drawn = useMemo(() => {
    const c = canvasOf(laid, text, chainOfSel);
    return { ...c, nodes: c.nodes.map((n) => (placed[n.id] ? { ...n, ...placed[n.id] } : n)) };
  }, [laid, placed, labels, chainOfSel]);
  const checked = useMemo(() => checkGraph(g, ix, draft.edits), [g, ix, draft.edits]);
  const problems: GraphProblem[] = [...refusals(edit.refused, draft.edits), ...checked.problems];

  /** Shows view `v` with node `pick` selected and in sight. */
  const show = (v: string, pick: (n: GraphNode) => boolean, d: GraphDraft = draft) => {
    const target = layoutFor(v, d).nodes.find(pick);
    const from = v === view ? cam : HOME_VIEW;
    if (v !== view) setView(v);
    if (target && cvRef.current) {
      const box = { x: target.x, y: target.y, w: target.w, h: target.h, ...(positions[v]?.[target.id] ?? {}) };
      setCam(revealView(from, box, { w: cvRef.current.clientWidth, h: cvRef.current.clientHeight }));
    } else setCam(from);
    setSel(target?.id ?? null);
    setWire(null);
  };
  const viewOfChain = (chain: string) => ix.clips.get(chain)?.group ?? view;
  const chainView = (chain: string) => (laid.nodes.some((n) => n.ref.kind === 'seg' && n.ref.chain === chain) ? view : viewOfChain(chain));

  const insert = (chain: string, index: number, clip: string) => {
    // chain_edit rewrites links by clip: a clip the chain already plays would splice it into another chain.
    if (proposedSegs(g, ix, chain, draft.edits).some((s) => s.clip === clip)) return toast(t('graph.inChain', { name: nameOf(clip) }), { severity: 'warning' });
    const next = withEdit(draft, { op: 'insert', chain, index, clip });
    edit.change(() => next);
    show(chainView(chain), (n) => n.ref.kind === 'seg' && n.ref.chain === chain && n.ref.index === index, next);
  };

  /** A library item pressed, or dropped on node `target`. */
  const place = (item: LibraryItem, target: GraphRef | null) => {
    if (item.pool) return show(item.pool.group, (n) => n.ref.kind === 'trigger' && n.ref.pool.key === item.pool!.key);
    if (item.group === 'pose') {
      const isBase = (n: GraphNode) => n.ref.kind === 'base' && n.ref.base.clip === item.id;
      const at = [view, ...views.map((x) => x.id)].find((v) => layoutFor(v, draft).nodes.some(isBase));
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
      if (entries.some((e) => e.clip === clip)) return toast(t('graph.already', { name: item.name, pool: triggerName(pool, groupTitle) }), { severity: 'warning' });
      if (entries.length >= MAX_ENTRIES) return toast(t('shared.poolFull', { max: MAX_ENTRIES }), { severity: 'warning' });
      if (!candidates(g, ix, pool.posture, entries).includes(clip)) return toast(t('graph.wrongPose', { name: item.name, pool: triggerName(pool, groupTitle) }), { severity: 'warning' });
      return edit.change((d) => setPool(d, stored, pool.key, [...entries, { clip, weight: 1 }]));
    }
    toast(t('graph.pickTarget'), { severity: 'warning' });
  };

  /** A library item dropped at world point `p`: onto the node drawn there, if any. */
  const drop = (p: CanvasPoint, data: DataTransfer) => {
    const item = library.find((x) => x.id === data.getData(DRAG_TYPE));
    if (!item) return;
    const under = drawn.nodes.find((n) => p.x >= n.x && p.x <= n.x + n.w && p.y >= n.y && p.y <= n.y + n.h);
    place(item, laid.nodes.find((n) => n.id === under?.id)?.ref ?? null);
  };

  const library = useMemo(() => libraryItems(g, ix, pools, groupTitle), [g, ix, pools]);

  const playBlock = offline ? t('shared.processNotRunning') : noPlay ? t('settings.noPlay') : chainOfSel == null ? t('graph.playPick') : null;
  const play = () => {
    if (!chainOfSel) return;
    void getBridge()
      .avatar.playChain(id, { start: chainOfSel })
      .then(
        () => toast(t('settings.playing', { name: labelOf(chainOfSel) })),
        (e: unknown) => {
          // The shell writes each refusal's detail in the UI's language (motion-chain.ts chainRejected, chainRefused).
          const f = bridgeFailure(e);
          if (f.code === 'not_implemented') {
            setNoPlay(true);
            toast(t('settings.noPlay'), { severity: 'warning' });
          } else toast(t('settings.playFailed', { reason: f.code === 'unknown_action' ? t('shared.noChain') : (f.detail ?? t('shared.rendererNoResponse')) }), { severity: 'danger' });
        },
      );
  };

  const leave = () => {
    if (edit.busy) return toast(t('settings.saving'), { severity: 'warning' });
    if (edit.n === 0) return go({ pane: 'motion' });
    ask({ title: t('graph.leave.title'), note: t('graph.leave.note', { count: edit.n }), danger: true, confirmLabel: t('graph.leave.confirm'), onConfirm: () => go({ pane: 'motion' }) });
  };
  // The window's top bar is hidden while the editor is open, so Esc going up a level is the editor's; a picked wire lets go first.
  const escRef = useRef(leave);
  escRef.current = pickedWire ? () => setWire(null) : leave;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented || pageKeysOff(e)) return;
      e.preventDefault();
      escRef.current();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const ctx: GraphCtx = {
    g,
    ix,
    mg,
    pools,
    rows,
    stored,
    draft,
    lock,
    adjusted: edit.adjusted,
    dropped,
    onDrop: (pool, clip) => setDropped((s) => new Set(s).add(`${pool}\n${clip}`)),
    labelOf,
    nameOf,
    groupTitle,
    entriesOf,
    chainOn: on,
    change: edit.change,
    insert,
    toast,
  };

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
  const gaps = problems.filter((x) => x.kind === 'gap').length;
  const hard = problems.filter((x) => x.kind === 'hard').length;
  const jump = (x: GraphProblem) => {
    if (!x.chain) return;
    const j = x.junction;
    const chain = x.chain;
    const v = viewOfChain(chain);
    if (x.kind === 'gap' && j) show(v, (n) => n.ref.kind === 'gap' && n.ref.chain === chain && n.ref.junction.from === j.from && n.ref.junction.to === j.to);
    else show(v, (n) => n.ref.kind === 'seg' && n.ref.chain === chain && (!j || n.ref.seg.clip === (j.where === 'exit' ? j.from : j.to)));
  };

  return (
    <section className={styles.root} aria-label={t('graph.title')} data-motion-graph="" data-theme="dark">
      <EdgeDeco />
      <div className={styles.top}>
        <RoundKey kind="back" label={t('graph.back')} onClick={leave} />
        <span className={styles.crumb}>
          <Icon name="hand" size={20} />
          {name}
          <em>/</em>
          <span>{t('graph.title')}</span>
          <em>/</em>
        </span>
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
        />
        <IconBtn icon="undo" shape="disc" label={t('graph.undo')} disabled={!edit.canUndo || lock != null} {...(lock ? { disabledReason: lock } : {})} onClick={edit.undo} />
        <IconBtn icon="redo" shape="disc" label={t('graph.redo')} disabled={!edit.canRedo || lock != null} {...(lock ? { disabledReason: lock } : {})} onClick={edit.redo} />
        {edit.n > 0 && (
          <span className={styles.dirty} data-unsaved="">
            <Diamond tone="yellow" size={7} />
            {t('graph.unsaved', { count: edit.n })}
          </span>
        )}
        <span className={styles.sp} />
        {g.chains_edited && edit.n === 0 && (
          <Btn
            variant="secondary"
            size="sm"
            disabled={lock != null}
            {...(lock ? { disabledReason: lock } : {})}
            onClick={edit.restore}
          >
            {t('graph.restore.button')}
          </Btn>
        )}
        <span className={styles.chk}>
          <Btn variant="secondary" size="sm" pressed={side === 'check'} onClick={() => setSide(side === 'check' ? 'inspect' : 'check')}>
            {t('graph.check')}
          </Btn>
          {problems.length > 0 && <CountBadge count={problems.length} label={t('graph.problems', { count: problems.length })} />}
        </span>
        <Btn variant="ghost" size="sm" disabled={playBlock != null} {...(playBlock ? { disabledReason: playBlock } : {})} onClick={play}>
          {t('graph.play')}
        </Btn>
        <Btn
          variant="primary"
          size="lg"
          loading={edit.busy != null}
          disabled={edit.n === 0 || lock != null}
          {...(lock ? { disabledReason: lock } : edit.n === 0 ? { disabledReason: t('editBar.noChanges') } : {})}
          onClick={() => void edit.save()}
        >
          {t('common:actions.save')}
        </Btn>
      </div>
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
              setSide('inspect');
            }
          }}
          selectedWire={pickedWire ? wire : null}
          onSelectWire={(w) => {
            setWire(w);
            if (w) {
              setSel(null);
              setSide('inspect');
            }
          }}
          onDropItem={drop}
          onMove={(m) => setPositions((s) => ({ ...s, [view]: { ...(s[view] ?? {}), ...m } }))}
          legend={legend}
          ground="dots"
          look="editor"
        />
      </div>
      <GraphTimeline character={id} g={g} ix={ix} edits={draft.edits} blends={blends} nodes={laid.nodes} chain={chainOfSel} picked={sel} nameOf={nameOf} labelOf={labelOf} blocked={offline || switching} toast={toast} />
      <aside className={styles.ins} aria-label={t('graph.inspector')}>
        {readError}
        {groupsError != null && <ErrBar message={t('settings.readGroupsFailed', { reason: failure(groupsError).text })} onRetry={onRetryGroups} />}
        {side === 'check' ? (
          <div data-check-list="">
            <div className={styles.chkHead}>
              <b>{t('graph.check')}</b>
              <small>{t('graph.checkSum', { gaps, hard })}</small>
              <IconBtn icon="close" size="sm" label={t('graph.closeCheck')} onClick={() => setSide('inspect')} />
            </div>
            <div className={styles.list}>
              {problems.map((x, i) => {
                const title = x.junction ? `${nameOf(x.junction.from)} → ${nameOf(x.junction.to)}` : (x.text ?? '');
                const sub = x.kind === 'hard' ? t('graph.hardSub', { gap: Math.round((x.junction?.gap ?? 0) * 10) / 10 }) : x.kind === 'gap' ? t('graph.gapSub') : x.chain ? labelOf(x.chain) : undefined;
                return (
                  <Row
                    key={i}
                    height="compact"
                    title={title}
                    sub={sub}
                    tip={sub ? `${title}\n${sub}` : title}
                    badge={<Pill tone={x.kind === 'hard' ? 'warn' : 'danger'}>{t(`graph.sev.${x.kind}`)}</Pill>}
                    attention={x.kind !== 'hard'}
                    onClick={() => jump(x)}
                    data-problem={x.kind}
                  />
                );
              })}
            </div>
            <p className={styles.ok}>{t('graph.fine', { count: checked.fine })}</p>
          </div>
        ) : (
          <GraphInspector c={ctx} sel={picked?.ref ?? null} wire={pickedWire} />
        )}
      </aside>
    </section>
  );
}
