import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { WEIGHT_NORMAL } from '../../../../../protocol/ui-bridge/motion.mts';
import { getBridge, type AvatarAction, type ChainEdit, type MotionOverrides } from '../../../bridge';
import { get } from '../../../bridge/agentd';
import type { BehaviorActionSwitchesResponse } from '../../../bridge/agentd-routes.generated';
import { motionGroups, type MotionGroups } from '../../../bridge/motionGroups';
import { EdgeDeco } from '../../../shell/EdgeDeco';
import type { ConfirmSpec, Toast } from '../../../shell/feedback';
import { Btn, CountBadge, ErrBar, Icon, IconBtn, Pill, Row, Select, Skel } from '../../../ui';
import { Canvas, revealView, useKept, type CanvasLegendItem, type CanvasPoint, type CanvasView } from '../../../ui/canvas';
import { pageKeysOff } from '../../../ui/overlay';
import { RoundKey } from '../../../ui/game';
import { bridgeFailure, shellReason } from '../../../domain/errorText';
import { failure } from '../api';
import { go } from '../Side';
import { indexGraph } from './chainPath';
import { clipName, groupName, playsOld, readGraph, type MotionGraph as Graph } from './graph';
import { GraphInspector, MAX_ENTRIES, type GraphCtx } from './GraphInspector';
import { DRAG_TYPE, GraphLibrary } from './GraphLibrary';
import { canvasOf } from './GraphNodes';
import { GraphTimeline } from './GraphTimeline';
import { layoutView, triggerName, viewsOf, type GraphRef } from './layout';
import { chainJoints, type Junction } from './joints';
import { danceChain, libraryItems, type LibraryItem } from './library';
import { candidates, packEntries, poolsOf, type Pool } from './pools';
import { useGraphEdit, withValue } from './useGraphEdit';
import { useMotions } from '../useMotions';
import styles from './MotionGraph.module.css';

interface MotionGraphProps {
  character: string;
  name: string;
  switching: boolean;
  offline: boolean;
  toast: Toast;
  ask: (spec: ConfirmSpec) => void;
}

const KEPT = { staleTime: Infinity, refetchOnWindowFocus: 'always' } as const;
const NO_POSITIONS: Record<string, CanvasPoint> = {};
const NO_ACTIONS: AvatarAction[] = [];
const HOME_VIEW: CanvasView = { x: 12, y: 0, zoom: 1 };

export function MotionGraph(p: MotionGraphProps) {
  // Another character starts over: the steps and the selection belong to the one left.
  return <Reader key={p.character} {...p} />;
}

function Reader(p: MotionGraphProps) {
  const { t } = useTranslation('motions');
  const id = p.character;
  const graph = useQuery({ queryKey: ['character', 'motion-graph', id], queryFn: () => readGraph(id), enabled: id !== '', ...KEPT });
  const ov = useQuery({ queryKey: ['character', 'motion-overrides', id], queryFn: () => getBridge().avatar.motionOverrides.get(id), enabled: id !== '', ...KEPT });
  const groups = useQuery({ queryKey: ['character', 'motion-groups', id], queryFn: () => motionGroups(id), enabled: id !== '', ...KEPT });
  const actions = useQuery({ queryKey: ['character', 'motions', id], queryFn: () => getBridge().avatar.actions(), enabled: id !== '' });
  const switches = useQuery({ queryKey: ['character', 'motions', id, 'switches'], queryFn: () => get<BehaviorActionSwitchesResponse>(`/behavior/action_switches?character_id=${id}`), enabled: id !== '' });
  const back = <RoundKey kind="back" label={t('graph.back')} onClick={() => go({ pane: 'motion' })} />;
  const graphFailed = graph.isError && <ErrBar message={t('settings.readGraphFailed', { reason: failure(graph.error).text })} onRetry={() => void graph.refetch()} />;
  const ovFailed = ov.isError && <ErrBar message={t('settings.readOverridesFailed', { reason: shellReason(ov.error) })} onRetry={() => void ov.refetch()} />;
  let body;
  if (id === '') body = <p className={styles.hint}>{t('graph.noCharacter')}</p>;
  else if (graph.data === null) body = <p className={styles.hint}>{t('settings.noGraph')}</p>;
  // A failed read again keeps the editor; the error shows over the inspector.
  else if (graph.data && ov.data) {
    return <Editor {...p} g={graph.data} reread={async () => (await graph.refetch()).data} stored={ov.data} actions={actions.data ?? NO_ACTIONS} table={switches.data} mg={groups.data} readError={<>{graphFailed}{ovFailed}</>} groupsError={groups.isError ? groups.error : null} onRetryGroups={() => void groups.refetch()} />;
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
  reread: () => Promise<Graph | null | undefined>;
  stored: MotionOverrides;
  actions: AvatarAction[];
  /** agentd's switches; undefined until read. */
  table: BehaviorActionSwitchesResponse | undefined;
  mg: MotionGroups | undefined;
  readError: ReactNode;
  groupsError: unknown;
  onRetryGroups: () => void;
}

function Editor({ character: id, name, switching, offline, toast, ask, g, reread, stored, actions, table, mg, readError, groupsError, onRetryGroups }: EditorProps) {
  const { t } = useTranslation(['motions', 'common']);
  const qc = useQueryClient();
  const ix = useMemo(() => indexGraph(g, new Map(actions.map((a) => [a.id, a.label]))), [g, actions]);
  const actionOf = useMemo(() => {
    const by = new Map(actions.flatMap((a) => (a.missing ? [] : (a.clips ?? []).map((c) => [c, a] as const))));
    const held = new Set(Object.values(table?.clips ?? {}).flat());
    return (chain: string): AvatarAction | undefined => {
      if (by.has(chain) || !table || held.has(chain)) return by.get(chain);
      const base = ix.clips.get(chain)?.uses.some((u) => u.type === 'base' || u.type === 'bridge' || u.type === 'binding');
      return { id: chain, label: clipName(ix, chain), enabled: table.switches[chain] ?? true, ...(base && { requiredReason: 'base' }) };
    };
  }, [actions, table, ix]);
  const switches = useMotions({ character: id, actions, toast });
  const pools = useMemo(() => poolsOf(g, mg), [g, mg]);
  const views = useMemo(() => viewsOf(g, ix, pools), [g, ix, pools]);
  const firstView = pools.find((x) => x.kind === 'tier')?.group ?? views[0]?.id ?? '';
  const [view, setView] = useState(firstView);
  const [sel, setSel] = useState<string | null>(null);
  const [wire, setWire] = useState<string | null>(null);
  const [side, setSide] = useState<'inspect' | 'check'>('inspect');
  const [cam, setCam] = useState<CanvasView>(HOME_VIEW);
  const [positions, setPositions] = useKept<Record<string, Record<string, CanvasPoint>>>(`ef.graph.places.${id}`, {});
  const [dropped, setDropped] = useState<ReadonlySet<string>>(() => new Set());
  const [noPlay, setNoPlay] = useState(false);
  const cvRef = useRef<HTMLDivElement>(null);
  const save = useGraphEdit({
    character: id,
    over: stored,
    g,
    toast,
    onOver: (o) => qc.setQueryData(['character', 'motion-overrides', id], o),
    reread: () => {
      void qc.invalidateQueries({ queryKey: ['character', 'motion-groups', id] });
      return reread();
    },
  });
  const over = save.over;

  const nameOf = (c: string) => clipName(ix, c);
  const groupTitle = (x: string) => groupName(g, x);
  const entriesOf = (pool: Pool) => over.pools[pool.key] ?? packEntries(pool);
  const chainOn = (chain: string) => {
    const a = actionOf(chain);
    return a == null || switches.value(a);
  };
  const lock = offline ? t('shared.processNotRunning') : switching ? t('shared.switching') : null;

  const layoutFor = (v: string) => layoutView(g, ix, pools, v, entriesOf);
  const laid = useMemo(() => layoutFor(view), [g, ix, pools, view, over.pools]);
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

  const text = { g, ix, nameOf, groupTitle, chainOn };
  const drawn = useMemo(() => {
    const c = canvasOf(laid, text, chainOfSel);
    return { ...c, nodes: c.nodes.map((n) => ({ ...n, ...placed[n.id] })) };
  }, [laid, placed, chainOfSel, actionOf, switches.value]);
  const { problems, fine } = useMemo(() => {
    const joints = Object.keys(g.chains).flatMap((chain) => (danceChain(ix, chain) ? [] : chainJoints(g, ix, chain).junctions.map((j) => ({ chain, j }))));
    const faulty = joints.filter((x) => x.j.fault);
    // Missing transitions first: a chain with one does not play.
    return { problems: faulty.sort((a, b) => Number(a.j.fault !== 'gap') - Number(b.j.fault !== 'gap')), fine: joints.length - faulty.length };
  }, [g, ix]);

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
  useEffect(() => {
    const p = placing.current;
    placing.current = null;
    if (p) show(chainView(p.chain), (r) => r.kind === 'seg' && r.chain === p.chain && r.index === p.index);
  }, [g]);
  const edit = async (e: ChainEdit) => {
    if (e.op === 'set') return save.edit(e);
    // chain_edit rewrites links by clip: a clip the chain already plays would splice it into another chain.
    if (g.chains[e.chain]!.some((s) => s.clip === e.clip)) {
      toast(t('graph.inChain', { name: nameOf(e.clip) }), { severity: 'warning' });
      return false;
    }
    if (!save.busy) placing.current = { chain: e.chain, index: e.index };
    const saved = await save.edit(e);
    if (!saved && !save.busy) placing.current = null;
    return saved;
  };
  const insert = (chain: string, index: number, clip: string) => void edit({ op: 'insert', chain, index, clip });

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
      if (entries.some((e) => e.clip === clip)) return toast(t('graph.already', { name: item.name, pool: triggerName(pool, groupTitle) }), { severity: 'warning' });
      if (entries.length >= MAX_ENTRIES) return toast(t('shared.poolFull', { max: MAX_ENTRIES }), { severity: 'warning' });
      if (!candidates(g, ix, pool.posture, entries).includes(clip)) return toast(t('graph.wrongPose', { name: item.name, pool: triggerName(pool, groupTitle) }), { severity: 'warning' });
      return save.change(null, withValue(over, 'pools', pool.key, [...entries, { clip, weight: WEIGHT_NORMAL }]));
    }
    toast(t('graph.pickTarget'), { severity: 'warning' });
  };

  const drop = (p: CanvasPoint, data: DataTransfer) => {
    const item = library.find((x) => x.id === data.getData(DRAG_TYPE));
    if (!item) return;
    const under = drawn.nodes.find((n) => p.x >= n.x && p.x <= n.x + n.w && p.y >= n.y && p.y <= n.y + n.h);
    place(item, laid.nodes.find((n) => n.id === under?.id)?.ref ?? null);
  };

  const library = useMemo(() => libraryItems(g, ix, pools, groupTitle), [g, ix, pools]);

  const playBlock = offline ? t('shared.processNotRunning') : noPlay ? t('settings.noPlay') : chainOfSel == null ? t('graph.playPick') : null;
  const play = async () => {
    if (!chainOfSel) return;
    try {
      if (await playsOld(() => g, () => [chainOfSel])) return toast(t('graph.playLater'), { severity: 'warning' });
      await getBridge().avatar.playChain(id, { start: chainOfSel });
      toast(t('settings.playing', { name: nameOf(chainOfSel) }));
    } catch (e) {
      const f = bridgeFailure(e);
      if (f.code === 'not_implemented') {
        setNoPlay(true);
        toast(t('settings.noPlay'), { severity: 'warning' });
      } else toast(t('settings.playFailed', { reason: f.code === 'unknown_action' ? t('shared.noChain') : shellReason(e) }), { severity: 'danger' });
    }
  };

  const leave = () => go({ pane: 'motion' });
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
    over,
    lock,
    adjusted: save.adjusted,
    dropped,
    onDrop: (pool, clip) => setDropped((s) => new Set(s).add(`${pool}\n${clip}`)),
    nameOf,
    groupTitle,
    entriesOf,
    actionOf,
    isOn: switches.value,
    onSwitch: switches.apply,
    change: save.change,
    edit,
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
  const count = (fault: Junction['fault']) => problems.filter((x) => x.j.fault === fault).length;
  const jump = (chain: string, j: Junction) =>
    show(viewOfChain(chain), (r) =>
      j.fault === 'gap'
        ? r.kind === 'gap' && r.chain === chain && r.junction.from === j.from && r.junction.to === j.to
        : r.kind === 'seg' && r.chain === chain && r.seg.clip === (j.where === 'exit' ? j.from : j.to),
    );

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
        <IconBtn icon="undo" shape="disc" label={t('graph.undo')} disabled={!save.canUndo || lock != null} disabledReason={lock ?? undefined} onClick={save.undo} />
        <IconBtn icon="redo" shape="disc" label={t('graph.redo')} disabled={!save.canRedo || lock != null} disabledReason={lock ?? undefined} onClick={save.redo} />
        <span className={styles.sp} />
        {g.chain_edits.length > 0 && (
          <Btn
            variant="secondary"
            size="sm"
            disabled={lock != null}
            disabledReason={lock ?? undefined}
            onClick={() => ask({ title: t('graph.restore.title'), note: t('graph.restore.note'), danger: true, confirmLabel: t('graph.restore.confirm'), onConfirm: () => void save.restore() })}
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
        <Btn variant="ghost" size="sm" disabled={playBlock != null} disabledReason={playBlock ?? undefined} onClick={() => void play()}>
          {t('graph.play')}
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
          onMove={(m) => setPositions({ ...positions, [view]: { ...placed, ...m } })}
          onArrange={() => setPositions({ ...positions, [view]: NO_POSITIONS })}
          legend={legend}
          ground="dots"
          look="editor"
        />
      </div>
      <GraphTimeline character={id} g={g} ix={ix} blends={over.blend_in} nodes={laid.nodes} chain={chainOfSel} picked={sel} nameOf={nameOf} blocked={offline || switching} toast={toast} />
      <aside className={styles.ins} aria-label={t('graph.inspector')}>
        {readError}
        {groupsError != null && <ErrBar message={t('settings.readGroupsFailed', { reason: failure(groupsError).text })} onRetry={onRetryGroups} />}
        {side === 'check' ? (
          <div data-check-list="">
            <div className={styles.chkHead}>
              <b>{t('graph.check')}</b>
              <small>{t('graph.checkSum', { gaps: count('gap'), hard: count('hard') })}</small>
              <IconBtn icon="close" size="sm" label={t('graph.closeCheck')} onClick={() => setSide('inspect')} />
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
          <GraphInspector c={ctx} sel={picked?.ref ?? null} wire={pickedWire} />
        )}
      </aside>
    </section>
  );
}
