import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { type PluginId, PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { pluginKey, usePlugins } from '../../shell/plugins';
import { pageKeysOff } from '../../ui';
import { FeatureIcon, TechTag } from '../../ui/game';
import { boundsOf, Canvas, fitView, layout, type CanvasGroupProps, type CanvasJoinSpec, type CanvasNodeSpec, type CanvasPoint, type CanvasView, type CanvasWire } from '../../ui/canvas';
import { useSettings } from '../settings/ctx';
import { FeatureServices, usePluginsState } from '../settings/featureState';
import { useComponents } from '../settings/groups/Components';
import { useServices } from '../settings/groups/ServicesData';
import { cardOf, useRowShown } from '../settings/registry';
import { SHOWCASE_ITEMS, type CodexGoal } from '../../features/codex';
import { FeatureDetail } from './Detail';
import { userPlugins } from '../../shell/pluginTable';
import { effectOf, iconOf, nameOf, type FeatureEntry } from './entries';
import { PluginDetail } from './PluginDetail';
import { PluginImport } from './PluginImport';
import { featureGraph, homeLayout, NODE, SECTIONS, type FeatureGraph } from './graph';
import { ViewSeg } from './ViewSeg';
import styles from './board.module.css';

/** A plug-in's switch as saved, before the backend restarts into it; the running one while config.json is unread. */
export function useSavedOn(): (id: string) => boolean {
  const { model } = useSettings();
  const running = usePlugins();
  return useMemo(() => {
    const vals = model.vals;
    return (id: string) => {
      const v = vals[pluginKey(id as PluginId)];
      return typeof v === 'boolean' ? v : running[id as PluginId] === true;
    };
  }, [model.vals, running]);
}

/** Whether a node is on: a user plug-in's switch is agentd's own, a built-in's as saved. */
export function useFeatureOn(entries: FeatureEntry[]): (id: string) => boolean {
  const saved = useSavedOn();
  return useMemo(() => {
    const users = new Map(entries.flatMap((e) => (e.user ? [[e.id, e.user.on && e.user.state !== 'broken'] as const] : [])));
    return (id: string) => users.get(id) ?? saved(id);
  }, [entries, saved]);
}

/** Height kept clear at the bottom of the first view, over the fit's own margin, for the legend. */
const LEGEND_ROW = 24;
/** The first view's margin round the frames. */
const FIT_PAD = 16;

function NodeBody({ entry, state, dim }: { entry: FeatureEntry; state: FeatureGraph['nodes'][number]['state']; dim?: boolean }) {
  const { t } = useTranslation(['settings', 'userPlugins']);
  const [icon, size] = iconOf(entry.icon);
  const broken = entry.user?.state === 'broken';
  const name = nameOf(entry.id, entry.user);
  return (
    <span className={styles.nodeInner} data-dim={dim || undefined}>
      <FeatureIcon name={icon} src={entry.user?.icon} size={size} tile="node" state={state} />
      <span className={styles.tx}>
        <b className={styles.name} title={name}>{name}</b>
        <small className={styles.effect}>{broken ? t('userPlugins:detail.broken', { reason: entry.user?.reason ?? '' }) : effectOf(entry)}</small>
      </span>
      <span className={styles.tag}>
        <TechTag state={state}>{broken ? t('userPlugins:detail.brokenTag') : t(`featureBoard.state.${state}`)}</TechTag>
      </span>
    </span>
  );
}

/** The board's 24 px from the legend capsule to the hint; at least 8 px from the hint to the zoom bar. */
const HINT_GAP = 24;
const HINT_END_GAP = 8;

/** The canvas's nodes: the built-ins GET /plugins lists (plugins.json's while agentd has not answered), then the user's own. */
export function useFeatureEntries(): FeatureEntry[] {
  const shown = useRowShown();
  const q = usePluginsState();
  return useMemo(() => {
    const listed = q.data?.plugins.filter((p) => p.kind === 'builtin');
    const builtins = (listed ?? PLUGINS).filter((p) => shown(pluginKey(p.id as PluginId)))
      .map((p): FeatureEntry => ({ id: p.id, icon: p.icon, section: p.section, entries: p.entries, requires: p.requires, user: null }));
    const users = userPlugins(q.data).map((u): FeatureEntry => ({ id: u.id, icon: u.icon, section: u.section, entries: [], requires: u.requires, user: u }));
    return [...builtins, ...users];
  }, [q.data, shown]);
}

/** 功能 as a free canvas: a frame per section with how many are on, a node per plug-in, wires from each prerequisite to what it frees
 *  (yellow while it runs, grey dashes while off; a diamond for any one of several); the picked node's details at the right. */
export function FeatureBoard() {
  const { t, i18n } = useTranslation(['settings', 'common']);
  const { item } = useSettings();
  const entries = useFeatureEntries();
  const on = useFeatureOn(entries);
  const services = useServices();
  // Only the voice and mocap cards show a component; a restart for one is 关于's.
  const components = useComponents({ enabled: on('voice') || on('motion_capture') });
  // A developer plug-in shows only in 开发者模式.
  const items = useMemo(() => entries.map((e) => ({ id: e.id, requires: e.requires, section: e.section })), [entries]);
  const byId = useMemo(() => new Map(entries.map((e) => [e.id, e])), [entries]);
  const graph = useMemo(() => featureGraph(items, on), [items, on]);
  const home = useMemo(() => homeLayout(items), [items]);
  const [moved, setMoved] = useState<Record<string, CanvasPoint>>({});
  const [goal, setGoal] = useState<CodexGoal>('all');
  const goalSet = useMemo(() => {
    if (goal === 'all') return null;
    return new Set<string>(SHOWCASE_ITEMS.filter((s) => s.goal === goal).map((s) => s.id));
  }, [goal]);

  // A link to a plug-in or one of its rows picks its node; otherwise the first one.
  // A node's own switch picks that node: cardOf sends plugins.harness_bridge to 「AI 对话」, where 设置 draws it.
  const own = item ? entries.find((e) => !e.user && pluginKey(e.id as PluginId) === item)?.id : undefined;
  const linked = item ? (byId.has(item) ? item : (own ?? cardOf(item, on))) : null;
  const [picked, setPicked] = useState<{ from: string | null; id: string | null } | null>(null);
  // A pick holds until the next link, to another row of the same card too.
  const sel = picked && picked.from === (item ?? null) ? picked.id : (linked ?? graph.nodes[0]?.id ?? null);
  const pick = (id: string | null) => setPicked({ from: item ?? null, id });

  const lang = i18n.language;
  const nodes = useMemo((): CanvasNodeSpec[] => {
    const at = (id: string) => moved[id] ?? home[id]!;
    return [
      ...graph.nodes.map((n): CanvasNodeSpec => ({
        id: n.id,
        ...at(n.id),
        ...NODE,
        state: n.state,
        label: t('featureBoard.nodeLabel', { name: nameOf(n.id, byId.get(n.id)?.user), state: t(`featureBoard.state.${n.state}`) }),
        ...(n.section === 'custom' ? { badge: t('featureBoard.plugin') } : {}),
        children: <NodeBody entry={byId.get(n.id)!} state={n.state} dim={goalSet != null && !goalSet.has(n.id)} />,
      })),
    ];
    // `lang`: the text again in another display language.
  }, [graph, home, moved, lang, byId, goalSet]);
  const groups = useMemo(
    (): CanvasGroupProps[] =>
      graph.sections.flatMap((s) => {
        const spec = SECTIONS.find((x) => x.id === s.id)!;
        // 自定义插件 shows once the user has a plug-in of their own: importing one has no backend yet.
        if (s.members.length === 0) return [];
        return [{ id: s.id, members: s.members, title: t(`featureBoard.sections.${s.id}`), count: `${s.lit}/${s.members.length}`, ...(spec.tone ? { tone: spec.tone } : {}), ...(spec.dashed ? { dashed: true } : {}) }];
      }),
    [graph, lang],
  );
  const wires: CanvasWire[] = graph.wires;
  const joins = useMemo((): CanvasJoinSpec[] => graph.joins.map((j) => ({ ...j, label: t('featureBoard.any') })),
    [graph, lang]);
  const legend = useMemo(
    () => [
      { mark: 'lit' as const, label: t('featureBoard.legend.lit') },
      { mark: 'off' as const, label: t('featureBoard.legend.off') },
      { mark: 'join' as const, label: t('featureBoard.legend.join') },
    ],
    [lang],
  );
  const arrange = useMemo(() => () => home, [home]);
  // The first view: every frame with its title, above the legend along the bottom (the canvas's own fit would run under it).
  const box = useRef<HTMLDivElement>(null);
  const goals = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<CanvasView>();
  const fitted = useRef<{ w: number; h: number }>(null);
  const fit = () => {
    const el = box.current;
    if (!el || el.clientWidth === 0 || (fitted.current?.w === el.clientWidth && fitted.current.h === el.clientHeight)) return;
    fitted.current = { w: el.clientWidth, h: el.clientHeight };
    const frames = [...layout(nodes, joins, wires, groups).frames.values()];
    // The goal filters float over the canvas's top: the frames start below them.
    const top = goals.current ? goals.current.offsetTop + goals.current.offsetHeight : 0;
    const whole = fitView(frames, { w: el.clientWidth, h: el.clientHeight - LEGEND_ROW - top }, FIT_PAD);
    // Room to spare: at 100 %, from the top left, as the game's tech tree opens.
    const b = boundsOf(frames);
    setView(whole.zoom < 1 ? { ...whole, y: whole.y + top } : { x: FIT_PAD + 4 - b.x, y: top + FIT_PAD - b.y, zoom: 1 });
  };
  const refit = useRef(fit);
  useLayoutEffect(() => {
    refit.current = fit;
    fit();
  });
  // A new window size fits the canvas again.
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => refit.current());
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // The hint follows the legend capsule, whose length is its copy's, and shows only where it ends short of the zoom bar.
  const hint = useRef<HTMLSpanElement>(null);
  const [legendEnd, setLegendEnd] = useState<number>();
  const [hintFits, setHintFits] = useState(true);
  useLayoutEffect(() => {
    const el = box.current;
    const capsule = el?.querySelector('[data-legend]');
    const zoom = el?.querySelector('[data-stub="CanvasZoomBar"]');
    if (!el || !capsule || !zoom || !hint.current || typeof ResizeObserver === 'undefined') return;
    const words = hint.current;
    const place = () => {
      const left = el.getBoundingClientRect().left;
      const end = capsule.getBoundingClientRect().right - left;
      setLegendEnd(end);
      setHintFits(end + HINT_GAP + words.getBoundingClientRect().width + HINT_END_GAP <= zoom.getBoundingClientRect().left - left);
    };
    place();
    // The copy's width is the web font's once it has loaded.
    void document.fonts?.ready.then(place);
    const ro = new ResizeObserver(place);
    for (const watched of [el, capsule, zoom, words]) ro.observe(watched);
    return () => ro.disconnect();
  }, []);
  const lit = graph.nodes.filter((n) => n.state === 'lit').length;
  const picks = sel != null && graph.nodes.some((n) => n.id === sel) ? sel : null;
  // Esc in the details closes them and goes back to their node, before the command bar's Esc leaves the page.
  const closeSide = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Escape' || e.defaultPrevented || pageKeysOff(e.nativeEvent)) return;
    e.preventDefault();
    pick(null);
    [...(box.current?.querySelectorAll<HTMLElement>('[data-node]') ?? [])].find((n) => n.dataset.node === picks)?.focus();
  };

  return (
    <FeatureServices.Provider value={services.runtimes}>
      <PageHeaderSlot
        right={
          <span className={styles.head}>
            <span className={styles.count}>
              <Trans t={t} i18nKey="featureBoard.count" values={{ on: lit, total: graph.nodes.length }} components={{ n: <b className={styles.num} /> }} />
            </span>
            <ViewSeg view="canvas" />
            <PluginImport on={on} onInstalled={pick} />
          </span>
        }
      />
      <div className={styles.board} data-picked={picks ?? undefined}>
        <div ref={box} className={styles.canvas} data-guide="features-canvas">
          <div ref={goals} className={styles.goalBar} role="group" aria-label={t('featureBoard.goal.label')}>
            {(['all', 'companion', 'screen', 'coding', 'creative'] as const).map((id) => (
              <button
                key={id}
                type="button"
                className={styles.goalPill}
                aria-pressed={goal === id}
                onClick={() => setGoal(id)}
              >
                {t(`featureBoard.goal.${id}`)}
              </button>
            ))}
          </div>
          <Canvas
            label={t('common:nav.features')}
            view={view}
            onView={setView}
            nodes={nodes}
            wires={wires}
            joins={joins}
            groups={groups}
            selected={picks}
            focusWires
            onSelect={pick}
            onMove={(m) => setMoved((was) => (m === home ? {} : { ...was, ...m }))}
            arrange={arrange}
            legend={legend}
            ground="hatch"
          />
          <span ref={hint} className={styles.hint} data-off={hintFits ? undefined : ''} style={legendEnd != null ? ({ '--legend-end': `${Math.round(legendEnd)}px` } as CSSProperties) : undefined}>
            {t('featureBoard.hint')}
          </span>
        </div>
        {picks && (
          // A click in the details picks their node: a switch turned there does not move a link's row to its other card.
          <aside className={styles.side} aria-label={nameOf(picks, byId.get(picks)?.user)} data-guide="features-detail" onClickCapture={() => pick(picks)} onKeyDown={closeSide}>
            {byId.get(picks)?.user ? (
              <PluginDetail key={picks} entry={byId.get(picks) as FeatureEntry & { user: NonNullable<FeatureEntry['user']> }} graph={graph} items={items} on={on} onPick={pick} onRemoved={() => pick(null)} />
            ) : (
              <FeatureDetail key={picks} id={picks as PluginId} graph={graph} items={entries} on={on} services={services} components={components} onPick={pick} />
            )}
          </aside>
        )}
      </div>
    </FeatureServices.Provider>
  );
}
