import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { pluginKey, usePlugins, type PluginId } from '../../shell/plugins';
import { Icon } from '../../ui';
import { Canvas, fitView, layout, type CanvasGroupProps, type CanvasJoinSpec, type CanvasNodeSpec, type CanvasPoint, type CanvasView, type CanvasWire } from '../../ui/canvas';
import { useDanceOffStops } from '../mmd/stopDesk';
import { useSettings } from '../settings/ctx';
import { FeatureServices } from '../settings/featureState';
import { useComponents } from '../settings/groups/Components';
import { useServices } from '../settings/groups/ServicesData';
import { cardOf, useRowShown } from '../settings/registry';
import { FeatureDetail } from './Detail';
import { effectOf, iconOf, nameOf } from './entries';
import { CUSTOM_EMPTY, featureGraph, homeLayout, NODE, SECTIONS, type FeatureGraph } from './graph';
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

/** Height kept clear at the bottom of the first view, over the fit's own margin, for the legend. */
const LEGEND_ROW = 40;

function NodeBody({ id, state }: { id: string; state: FeatureGraph['nodes'][number]['state'] }) {
  const { t } = useTranslation('settings');
  return (
    <>
      <span className={styles.ico}>
        <Icon name={iconOf(id)} size={20} />
        {state === 'lock' && (
          <span className={styles.lock}>
            <Icon name="lock" size={12} />
          </span>
        )}
      </span>
      <span className={styles.tx}>
        <b className={styles.name}>{nameOf(id)}</b>
        <small className={styles.effect}>{effectOf(id)}</small>
      </span>
      <span className={styles.tag}>{t(`featureBoard.state.${state}`)}</span>
    </>
  );
}

/** 功能 as a free canvas: a frame per section with how many are on, a node per plug-in, wires from each prerequisite to what it frees
 *  (yellow while it runs, grey dashes while off; a diamond for any one of several); the picked node's details at the right. */
export function FeatureBoard() {
  const { t, i18n } = useTranslation(['settings', 'common']);
  const { item } = useSettings();
  const shown = useRowShown();
  const on = useSavedOn();
  useDanceOffStops(on('dance'));
  const services = useServices();
  const components = useComponents();
  // A developer plug-in shows only in 开发者模式.
  const items = useMemo(() => PLUGINS.filter((p) => shown(pluginKey(p.id))).map((p) => ({ id: p.id as string, requires: p.requires as readonly string[] })), [shown]);
  const graph = useMemo(() => featureGraph(items, on), [items, on]);
  const home = useMemo(() => homeLayout(items), [items]);
  const [moved, setMoved] = useState<Record<string, CanvasPoint>>({});

  // A link to a plug-in or one of its rows picks its node; otherwise the first one.
  const linked = item ? cardOf(item) : null;
  const [picked, setPicked] = useState<{ from: string | null; id: string | null } | null>(null);
  const sel = picked && picked.from === linked ? picked.id : (linked ?? graph.nodes[0]?.id ?? null);
  const pick = (id: string | null) => setPicked({ from: linked, id });

  const lang = i18n.language;
  const nodes = useMemo((): CanvasNodeSpec[] => {
    const at = (id: string) => moved[id] ?? home[id]!;
    const custom = graph.sections.find((s) => s.id === 'custom')!;
    return [
      ...graph.nodes.map((n): CanvasNodeSpec => ({
        id: n.id,
        ...at(n.id),
        ...NODE,
        state: n.state,
        label: `${nameOf(n.id)}，${t(`featureBoard.state.${n.state}`)}`,
        ...(n.section === 'custom' ? { badge: t('featureBoard.plugin') } : {}),
        children: <NodeBody id={n.id} state={n.state} />,
      })),
      // A hidden placeholder the empty section's frame is sized round, its sentence alone showing: importing has no backend yet.
      ...(custom.members.length === 0
        ? [{ id: CUSTOM_EMPTY, ...at(CUSTOM_EMPTY), ...NODE, shape: 'add' as const, label: t('featureBoard.customEmpty'), children: <span className={styles.empty}>{t('featureBoard.customEmpty')}</span> }]
        : []),
    ];
    // `lang`: the text again in another display language.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, home, moved, lang]);
  const groups = useMemo(
    (): CanvasGroupProps[] =>
      graph.sections.flatMap((s) => {
        const spec = SECTIONS.find((x) => x.id === s.id)!;
        const members = s.members.length ? s.members : s.id === 'custom' ? [CUSTOM_EMPTY] : [];
        if (members.length === 0) return [];
        return [{ id: s.id, members, title: t(`featureBoard.sections.${s.id}`), ...(s.members.length ? { count: `${s.lit}/${s.members.length}` } : {}), ...(spec.tone ? { tone: spec.tone } : {}), ...(spec.dashed ? { dashed: true } : {}) }];
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [graph, lang],
  );
  const wires = useMemo((): CanvasWire[] => graph.wires, [graph]);
  const joins = useMemo((): CanvasJoinSpec[] => graph.joins.map((j) => ({ ...j, label: t('featureBoard.any') })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [graph, lang]);
  const legend = useMemo(
    () => [
      { mark: 'lit' as const, label: t('featureBoard.legend.lit') },
      { mark: 'off' as const, label: t('featureBoard.legend.off') },
      { mark: 'join' as const, label: t('featureBoard.legend.join') },
    ],
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [lang],
  );
  const arrange = useMemo(() => () => home, [home]);
  // The first view: every frame with its title, above the legend along the bottom (the canvas's own fit would run under it).
  const box = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<CanvasView>();
  const fitted = useRef(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (fitted.current || !el || el.clientWidth === 0) return;
    fitted.current = true;
    setView(fitView([...layout(nodes, joins, wires, groups).frames.values()], { w: el.clientWidth, h: el.clientHeight - LEGEND_ROW }));
  });
  const lit = graph.nodes.filter((n) => n.state === 'lit').length;
  const picks = sel != null && graph.nodes.some((n) => n.id === sel) ? sel : null;

  return (
    <FeatureServices.Provider value={services.runtimes}>
      <PageHeaderSlot
        right={
          <span className={styles.head}>
            <span className={styles.count}>{t('featureBoard.count', { on: lit, total: graph.nodes.length })}</span>
            <ViewSeg view="canvas" />
          </span>
        }
      />
      <div className={styles.board} data-picked={picks ?? undefined}>
        <div ref={box} className={styles.canvas} data-guide="features-canvas">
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
            onSelect={(id) => pick(id === CUSTOM_EMPTY ? null : id)}
            onMove={(m) => setMoved((was) => (m === home ? {} : { ...was, ...m }))}
            arrange={arrange}
            legend={legend}
            ground="hatch"
          />
        </div>
        {picks && (
          <aside className={styles.side} aria-label={nameOf(picks)} data-guide="features-detail">
            <FeatureDetail key={picks} id={picks as PluginId} graph={graph} items={items} on={on} services={services} components={components} onPick={pick} />
          </aside>
        )}
      </div>
    </FeatureServices.Provider>
  );
}

