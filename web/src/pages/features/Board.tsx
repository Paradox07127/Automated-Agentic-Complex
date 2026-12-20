import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { pluginKey, usePlugins, type PluginId } from '../../shell/plugins';
import { FeatureIcon, TechTag } from '../../ui/game';
import { boundsOf, Canvas, fitView, layout, type CanvasGroupProps, type CanvasJoinSpec, type CanvasNodeSpec, type CanvasPoint, type CanvasView, type CanvasWire } from '../../ui/canvas';
import { useDanceOffStops } from '../mmd/stopDesk';
import { useSettings } from '../settings/ctx';
import { FeatureServices } from '../settings/featureState';
import { useComponents } from '../settings/groups/Components';
import { useServices } from '../settings/groups/ServicesData';
import { cardOf, useRowShown } from '../settings/registry';
import { FeatureDetail } from './Detail';
import { effectOf, iconOf, nameOf } from './entries';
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

/** Height kept clear at the bottom of the first view, over the fit's own margin, for the legend. */
const LEGEND_ROW = 24;
/** The first view's margin round the frames. */
const FIT_PAD = 16;

function NodeBody({ id, state }: { id: string; state: FeatureGraph['nodes'][number]['state'] }) {
  const { t } = useTranslation('settings');
  const [icon, size] = iconOf(id);
  return (
    <>
      <FeatureIcon name={icon} size={size} tile="node" state={state} />
      <span className={styles.tx}>
        <b className={styles.name}>{nameOf(id)}</b>
        <small className={styles.effect}>{effectOf(id)}</small>
      </span>
      <span className={styles.tag}>
        <TechTag state={state}>{t(`featureBoard.state.${state}`)}</TechTag>
      </span>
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
  // Only the voice card shows a component; a restart for one is 关于's.
  const components = useComponents({ enabled: on('voice') });
  // A developer plug-in shows only in 开发者模式.
  const items = useMemo(() => PLUGINS.filter((p) => shown(pluginKey(p.id))).map((p) => ({ id: p.id as string, requires: p.requires as readonly string[] })), [shown]);
  const graph = useMemo(() => featureGraph(items, on), [items, on]);
  const home = useMemo(() => homeLayout(items), [items]);
  const [moved, setMoved] = useState<Record<string, CanvasPoint>>({});

  // A link to a plug-in or one of its rows picks its node; otherwise the first one.
  const linked = item ? cardOf(item) : null;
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
        label: t('featureBoard.nodeLabel', { name: nameOf(n.id), state: t(`featureBoard.state.${n.state}`) }),
        ...(n.section === 'custom' ? { badge: t('featureBoard.plugin') } : {}),
        children: <NodeBody id={n.id} state={n.state} />,
      })),
    ];
    // `lang`: the text again in another display language.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [graph, home, moved, lang]);
  const groups = useMemo(
    (): CanvasGroupProps[] =>
      graph.sections.flatMap((s) => {
        const spec = SECTIONS.find((x) => x.id === s.id)!;
        // 自定义插件 shows once the user has a plug-in of their own: importing one has no backend yet.
        const members = s.members;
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
    const frames = [...layout(nodes, joins, wires, groups).frames.values()];
    const fit = fitView(frames, { w: el.clientWidth, h: el.clientHeight - LEGEND_ROW }, FIT_PAD);
    // Room to spare: at 100 %, from the top left, as the game's tech tree opens.
    const b = boundsOf(frames);
    setView(fit.zoom < 1 ? fit : { x: FIT_PAD + 4 - b.x, y: FIT_PAD - b.y, zoom: 1 });
  });
  // The hint follows the legend capsule, whose length is its copy's.
  const [legendEnd, setLegendEnd] = useState<number>();
  useLayoutEffect(() => {
    const el = box.current;
    const capsule = el?.querySelector('[data-legend]');
    if (!el || !capsule || typeof ResizeObserver === 'undefined') return;
    const place = () => setLegendEnd(capsule.getBoundingClientRect().right - el.getBoundingClientRect().left);
    place();
    const ro = new ResizeObserver(place);
    ro.observe(capsule);
    return () => ro.disconnect();
  }, []);
  const lit = graph.nodes.filter((n) => n.state === 'lit').length;
  const picks = sel != null && graph.nodes.some((n) => n.id === sel) ? sel : null;

  return (
    <FeatureServices.Provider value={services.runtimes}>
      <PageHeaderSlot
        right={
          <span className={styles.head}>
            <span className={styles.count}>
              <Trans t={t} i18nKey="featureBoard.count" values={{ on: lit, total: graph.nodes.length }} components={{ n: <b className={styles.num} /> }} />
            </span>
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
            onSelect={pick}
            onMove={(m) => setMoved((was) => (m === home ? {} : { ...was, ...m }))}
            arrange={arrange}
            legend={legend}
            ground="hatch"
          />
          <span className={styles.hint} style={legendEnd != null ? ({ '--legend-end': `${Math.round(legendEnd)}px` } as CSSProperties) : undefined}>
            {t('featureBoard.hint')}
          </span>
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
