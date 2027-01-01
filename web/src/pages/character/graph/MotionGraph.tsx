import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge, type AvatarAction, type MotionOverrides } from '../../../bridge';
import { get } from '../../../bridge/agentd';
import type { BehaviorMotionEditsResponse } from '../../../bridge/agentd-routes.generated';
import { useAgentdConnection } from '../../../data/runtimeSnapshot';
import { EdgeDeco } from '../../../shell/EdgeDeco';
import type { ConfirmSpec, Toast } from '../../../shell/feedback';
import { Btn, CountBadge, Icon, IconBtn, ReadIssue, Skel } from '../../../ui';
import { pageKeysOff } from '../../../ui/overlay';
import { GameSeg, RoundKey } from '../../../ui/game';
import { bridgeFailure, shellReason } from '../../../domain/errorText';
import { PLAY_REFUSED, playRefusedSeverity } from '../../../features/character/labels';
import { useHostCharacter } from '../../../features/character/useHostCharacter';
import { go } from '../Side';
import { indexGraph } from './chainPath';
import { clipName, readGraph, type MotionGraph as Graph } from './graph';
import type { EditorCtx } from './GraphInspector';
import { chainJoints } from './joints';
import { poolsOf, type Pool } from './pools';
import { SceneView, type ScenePick } from './SceneView';
import { useGraphEdit } from './useGraphEdit';
import { useMotions } from '../useMotions';
import { WiringView } from './WiringView';
import styles from './MotionGraph.module.css';

interface MotionGraphProps {
  character: string;
  name: string;
  /** The action 「放进场合」 was pressed on: the editor opens asking which occasion it is for. */
  put: string | null;
  switching: boolean;
  offline: boolean;
  toast: Toast;
  ask: (spec: ConfirmSpec) => void;
}

const KEPT = { staleTime: Infinity, refetchOnWindowFocus: 'always' } as const;
const NO_ACTIONS: AvatarAction[] = [];

export function MotionGraph(p: MotionGraphProps) {
  // Another character starts over: the steps and the selection belong to the one left.
  return <Reader key={p.character} {...p} />;
}

function Reader(p: MotionGraphProps) {
  const { t } = useTranslation('motions');
  const id = p.character;
  const linked = useAgentdConnection() === 'connected';
  const { shown } = useHostCharacter();
  const graph = useQuery({ queryKey: ['character', 'motion-graph', id], queryFn: () => readGraph(id), enabled: id !== '', ...KEPT });
  const pack = graph.data?.package_key;
  // agentd answers with her whole lists over the package installed: another package's are never shown for it, nor again once it is back.
  const ov = useQuery({ queryKey: ['character', 'motion-overrides', id, pack], queryFn: () => getBridge().avatar.motionOverrides.get(id), enabled: pack !== undefined && linked, ...KEPT, gcTime: 0, placeholderData: keepPreviousData });
  const actions = useQuery({ queryKey: ['character', 'motions', id], queryFn: () => getBridge().avatar.actions(), enabled: id !== '' && shown === id });
  const switches = useQuery({ queryKey: ['character', 'motions', id, 'switches'], queryFn: () => get<BehaviorMotionEditsResponse>(`/behavior/motion_edits?character_id=${id}`), enabled: id !== '' });
  const back = <RoundKey kind="back" label={t('graph.back')} onClick={() => go({ pane: 'motion' })} />;
  const issues = (
    <>
      <ReadIssue q={graph} what={t('graph.title')} />
      <ReadIssue shell q={ov} what={t('graph.title')} />
    </>
  );
  let body;
  if (id === '') body = <p className={styles.hint}>{t('graph.noCharacter')}</p>;
  else if (graph.data === null) body = <p className={styles.hint}>{t('settings.noGraph')}</p>;
  else if (graph.data && ov.data)
    return (
      <>
        {issues}
        <Editor {...p} g={graph.data} reading={graph.isFetching} reread={async () => (await graph.refetch()).data} stored={ov.data} stale={ov.isPlaceholderData} actions={actions.data ?? NO_ACTIONS} table={switches.data} />
      </>
    );
  else body = <Skel rows={6} label={t('settings.loading')} still={graph.isError || ov.isError} />;
  return (
    <section className={styles.root} aria-label={t('graph.title')} data-motion-graph="" data-theme="dark">
      {issues}
      <EdgeDeco />
      <div className={styles.top}>{back}</div>
      <div className={styles.wait}>{body}</div>
    </section>
  );
}

interface EditorProps extends MotionGraphProps {
  g: Graph;
  /** The graph is being read again. */
  reading: boolean;
  reread: () => Promise<Graph | null | undefined>;
  stored: MotionOverrides;
  /** `stored` is still the package's before `g`. */
  stale: boolean;
  actions: AvatarAction[];
  /** agentd's switches; undefined until read. */
  table: BehaviorMotionEditsResponse | undefined;
}

function Editor({ character: id, name, put, switching, offline, toast, ask, g, reading, reread, stored, stale, actions, table }: EditorProps) {
  const { t } = useTranslation(['motions', 'common']);
  const qc = useQueryClient();
  const ix = useMemo(() => indexGraph(g), [g]);
  const actionOf = useMemo(() => {
    const by = new Map(actions.flatMap((a) => (a.missing ? [] : (a.clips ?? []).map((c) => [c, a] as const))));
    const held = new Set(Object.values(table?.clips ?? {}).flat());
    return (chain: string): AvatarAction | undefined => {
      if (by.has(chain) || !table || held.has(chain) || !ix.clips.has(chain)) return by.get(chain);
      return { id: chain, label: clipName(ix, chain), enabled: table.switches[chain] ?? true, ...(ix.clips.get(chain)?.fixed && { requiredReason: 'base' }) };
    };
  }, [actions, table, ix]);
  const switches = useMotions({ character: id, actions, toast });
  const pools = useMemo(() => poolsOf(g), [g]);
  const [view, setView] = useState<'scenes' | 'wiring'>('scenes');
  const [start, setStart] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [chain, setChain] = useState<string | null>(null);
  const [bar, setBar] = useState<HTMLElement | null>(null);
  const [scene, setScene] = useState<ScenePick>({ key: null, chain: null, put });
  const [noPlay, setNoPlay] = useState(false);
  const nameOf = useCallback((c: string) => clipName(ix, c), [ix]);
  const save = useGraphEdit({
    character: id,
    over: stored,
    stale,
    g,
    nameOf,
    toast,
    onOver: (o) => qc.setQueryData(['character', 'motion-overrides', id, g.package_key], o),
    reread: () => {
      void qc.invalidateQueries({ queryKey: ['character', 'motions', id] });
      return reread();
    },
  });
  const over = save.over;

  const entriesOf = (pool: Pool) => over.pools[pool.key] ?? pool.clips;
  const chainOn = (chain: string) => {
    const a = actionOf(chain);
    return a == null || switches.value(a);
  };
  const lock = offline ? t('shared.processNotRunning') : switching ? t('shared.switching') : null;

  const { problems, fine } = useMemo(() => {
    const joints = Object.keys(g.chains).flatMap((chain) => chainJoints(g, ix, chain).junctions.map((j) => ({ chain, j })));
    const faulty = joints.filter((x) => x.j.fault);
    // Missing transitions first: a chain with one does not play.
    return { problems: faulty.sort((a, b) => Number(a.j.fault !== 'gap') - Number(b.j.fault !== 'gap')), fine: joints.length - faulty.length };
  }, [g, ix]);

  const playBlock = offline ? t('shared.processNotRunning') : noPlay ? t('settings.noPlay') : chain === null ? t('graph.playPick') : g.chains[chain] ? null : t('pool.refused.unknown_clip');
  const play = async () => {
    if (chain === null) return;
    try {
      await getBridge().avatar.playChain(id, chain);
      toast(t('settings.playing', { name: nameOf(chain) }));
    } catch (e) {
      const f = bridgeFailure(e);
      if (f.code === 'not_implemented') {
        setNoPlay(true);
        toast(t('settings.noPlay'), { severity: 'warning' });
      } else toast(t('settings.playFailed', { reason: f.code === 'unknown_action' ? t('shared.noChain') : (PLAY_REFUSED[f.code ?? ''] ?? shellReason(e)) }), { severity: playRefusedSeverity(f.code ?? '') });
    }
  };

  const leave = () => go({ pane: 'motion' });
  // The window's top bar is hidden while the editor is open, so Esc going up a level is the editor's.
  const esc = useRef<(() => void) | null>(null);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented || pageKeysOff(e)) return;
      e.preventDefault();
      (esc.current ?? leave)();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const ctx: EditorCtx = {
    g,
    ix,
    pools,
    over,
    lock,
    marks: { ...save.marks, ...(switches.refused && { [`switch\n${switches.refused.id}`]: switches.refused.text }) },
    nameOf,
    entriesOf,
    actionOf,
    isOn: switches.value,
    chainOn,
    onSwitch: switches.apply,
    change: save.change,
    toast,
  };

  const wire = (on: string | null, check: boolean) => {
    setStart(on);
    setChecking(check);
    setView('wiring');
  };
  const shared = { c: ctx, onChain: setChain, esc };
  return (
    <section className={styles.root} aria-label={t('graph.title')} data-motion-graph={view} data-theme="dark">
      <EdgeDeco />
      <div className={styles.top}>
        <RoundKey kind="back" label={t('graph.back')} onClick={leave} />
        <span className={styles.crumb}>
          <Icon name="hub" size={20} />
          <span>{name}</span>
          <em>/</em>
          <span>{t('graph.title')}</span>
        </span>
        <GameSeg
          label={t('scene.view')}
          size="sm"
          width="auto"
          value={view}
          options={(['scenes', 'wiring'] as const).map((v) => ({ value: v, label: t(`scene.${v}`) }))}
          onChange={(v) => (v === 'wiring' ? wire(null, false) : setView('scenes'))}
        />
        <span ref={setBar} className={styles.slot} />
        <span className={styles.sp} />
        <IconBtn icon="undo" shape="disc" label={t('graph.undo')} disabled={!save.canUndo || lock != null} disabledReason={lock ?? undefined} onClick={save.undo} />
        <IconBtn icon="redo" shape="disc" label={t('graph.redo')} disabled={!save.canRedo || lock != null} disabledReason={lock ?? undefined} onClick={save.redo} />
        {Object.keys(g.chain_links).length > 0 && (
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
          <Btn variant="secondary" size="sm" pressed={view === 'wiring' && checking} onClick={() => (view === 'wiring' ? setChecking(!checking) : wire(null, true))}>
            {t('graph.check')}
          </Btn>
          {problems.length > 0 && <CountBadge count={problems.length} label={t('graph.problems', { count: problems.length })} />}
        </span>
        <Btn variant="ghost" size="sm" disabled={playBlock != null} disabledReason={playBlock ?? undefined} onClick={() => void play()}>
          {t('graph.play')}
        </Btn>
      </div>
      {view === 'wiring' ? (
        <WiringView {...shared} save={save} start={start} checking={checking} onChecking={setChecking} problems={problems} fine={fine} bar={bar} />
      ) : (
        <SceneView {...shared} reading={reading} pick={scene} onPick={setScene} onWire={(k) => wire(k, false)} />
      )}
    </section>
  );
}
