import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { CARD_TABLE } from '../../../../protocol/ui-bridge/components.mts';
import { type PluginId, PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { pluginKey, usePlugins } from '../../shell/plugins';
import { Btn, pageKeysOff } from '../../ui';
import { FeatureIcon, GameSeg, TechTag } from '../../ui/game';
import { Canvas, useKept, type CanvasGroupProps, type CanvasJoinSpec, type CanvasLegendItem, type CanvasNodeSpec, type CanvasPoint } from '../../ui/canvas';
import { useSettings } from '../settings/ctx';
import { type Feature, FeatureServices, useFeature, usePluginsState } from '../settings/featureState';
import { type Components, serviceCopy, useComponents } from '../settings/groups/Components';
import { type Services, useServices } from '../settings/groups/ServicesData';
import { cardOf, useRowShown } from '../settings/registry';
import { FeatureDetail } from './Detail';
import type { DetailTab } from './DetailFrame';
import { effectOf, iconOf, nameOf, type FeatureEntry } from './entries';
import { PluginDetail } from './PluginDetail';
import { PluginForm } from './PluginForm';
import { PluginImport } from './PluginImport';
import { covers, featureGraph, FRAMES, sideWidth, treeLayout, type FeatureState, type TreeLayout } from './graph';
import { Words } from './Words';
import styles from './board.module.css';

/** The row a link asks to download the card table with (FirstUseLine's). */
const TABLE_ROW = `use_${CARD_TABLE}`;

/** Whether each feature is on: a built-in's switch as saved, before the backend restarts into it (the running one while config.json is unread). */
function useFeatureOn(entries: FeatureEntry[]): (id: string) => boolean {
  const { vals } = useSettings().model;
  const running = usePlugins();
  return useMemo(() => {
    const users = new Map(entries.flatMap((e) => (e.user ? [[e.id, e.user.on && e.user.state !== 'broken'] as const] : [])));
    return (id: string) => {
      const v = vals[pluginKey(id as PluginId)];
      return users.get(id) ?? (typeof v === 'boolean' ? v : running[id as PluginId] === true);
    };
  }, [entries, vals, running]);
}

/** Why each feature that is on cannot be used, in a few words for its card, and why a user's plug-in is broken. */
function useWarnings(entries: FeatureEntry[], components: Components, services: Partial<Record<string, { mode: string }>>): ReadonlyMap<string, string> {
  const { t, i18n } = useTranslation(['settings', 'userPlugins']);
  const features = PLUGINS.map((p): [PluginId, Feature] => [p.id, useFeature(p.id)]);
  const absent = (service: string | undefined) =>
    components.body !== null && (service === 'motion' || service === 'mocap') && services[service]?.mode === 'app' && serviceCopy(components.body, service) === 'none';
  const out: Array<[string, string]> = [];
  for (const [id, f] of features) {
    if (f.state === 'missing_service') out.push([id, absent(f.missing[0]) ? t('featureBoard.notInstalled') : t('feature.state.missing_service')]);
    else if (f.state === 'missing_account' && f.missing.includes('screen_live')) out.push([id, t('feature.liveKey')]);
    else if (f.state === 'missing_account' || f.state === 'missing_permission') out.push([id, t(`feature.state.${f.state}`, { n: f.missing.length })]);
  }
  for (const e of entries) {
    if (e.user?.state === 'broken') out.push([e.id, t('userPlugins:detail.brokenTag')]);
    else if (e.user?.on && e.user.state === 'missing_account') out.push([e.id, t('feature.state.missing_account')]);
  }
  const key = JSON.stringify([out, i18n.language]);
  return useMemo(() => new Map(out), [key]);
}

/** A card's icon square and how much larger than its 38 px drawing the sprite is, by the tree's size; the trunk's own at the largest. */
const TILE: Readonly<Record<TreeLayout['size'], readonly [tile: number, zoom: number]>> = { full: [46, 1.25], small: [28, 0.85], mini: [28, 0.75] };
const TRUNK_TILE = [58, 1.6] as const;

function NodeBody({ entry, state, tag, size, brief }: { entry: FeatureEntry; state: FeatureState; tag: string | null; size: TreeLayout['size']; brief: boolean }) {
  const { t } = useTranslation(['settings', 'userPlugins']);
  const [icon, px] = iconOf(entry.icon);
  const trunk = entry.id === 'light_ai' && size === 'full' && !brief;
  const [tile, zoom] = trunk ? TRUNK_TILE : TILE[size];
  const name = nameOf(entry.id, entry.user);
  return (
    <>
      <FeatureIcon name={icon} src={entry.user?.icon} size={Math.round(px * zoom)} tile={tile} framed={size !== 'mini'} state={state} />
      <span className={styles.tx}>
        <b className={styles.name} data-trunk={entry.id === 'light_ai' || undefined} title={name}>
          <Words text={name} />
        </b>
        {!brief && size !== 'mini' && (
          <small className={styles.effect} data-long={entry.user !== null || undefined}>
            <Words text={entry.user?.state === 'broken' ? t('userPlugins:detail.broken', { reason: entry.user.reason ?? '' }) : effectOf(entry)} />
          </small>
        )}
      </span>
      {tag !== null && (
        <span className={styles.tag}>
          <TechTag>{tag}</TechTag>
        </span>
      )}
    </>
  );
}

/** The canvas's nodes: the built-ins, then the user's own. */
function useFeatureEntries(): FeatureEntry[] {
  const shown = useRowShown();
  const q = usePluginsState();
  return useMemo(() => {
    const builtins = PLUGINS.filter((p) => shown(pluginKey(p.id)))
      .map((p): FeatureEntry => ({ id: p.id, icon: p.icon, entries: p.entries, requires: p.requires, works_with: p.works_with, user: null }));
    const users = (q.data?.user ?? []).map((u): FeatureEntry => ({ id: u.id, icon: u.icon, entries: [], requires: u.requires, works_with: [], user: u }));
    return [...builtins, ...users];
  }, [q.data, shown]);
}

/** The page's size; the smallest window's until it is laid out. */
function usePageSize() {
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ w: 1280, h: 740 });
  useLayoutEffect(() => {
    const el = ref.current!;
    const read = () => el.clientWidth > 0 && setSize({ w: el.clientWidth, h: el.clientHeight });
    read();
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, size] as const;
}

export function FeatureBoard() {
  const services = useServices();
  return (
    <FeatureServices.Provider value={services.runtimes}>
      <Board services={services} />
    </FeatureServices.Provider>
  );
}

/** 功能 as the game's tech tree: a wire runs from each feature to what needs it; a diamond stands for any one of several. */
function Board({ services }: { services: Services }) {
  const { t, i18n } = useTranslation(['settings', 'common', 'userPlugins']);
  const { item } = useSettings();
  const entries = useFeatureEntries();
  const on = useFeatureOn(entries);
  // Only the voice, motion and mocap cards show a component; a restart for one is 关于's.
  const components = useComponents({ enabled: on('voice') || on('motion_generation') || on('motion_capture') });
  const warnings = useWarnings(entries, components, services.runtimes);
  const byId = useMemo(() => new Map(entries.map((e) => [e.id, e])), [entries]);
  const graph = useMemo(() => featureGraph(entries, on, new Set(warnings.keys())), [entries, on, warnings]);
  const [text, setText] = useKept<'brief' | 'full'>('ef.features.text', 'full');
  const brief = text === 'brief';
  /** How far each moved node is from its place, in columns and rows, so it goes along with the window. */
  const [moved, setMoved] = useKept<Record<string, CanvasPoint>>('ef.features.moved', {});

  // A link to a plug-in or one of its rows picks its node.
  const linked = !item ? null : byId.has(item) ? item : item === TABLE_ROW ? 'card_game' : cardOf(item, on);
  const from = item ?? null;
  // A pick, and a tab turned to, holds until the next link, to another row of the same card too.
  const [picked, setPicked] = useState<{ from: string | null; id: string | null } | null>(null);
  const [turned, setTurned] = useState<{ from: string | null; tab: DetailTab } | null>(null);
  const [open, setOpen] = useState(false);
  const wanted = picked && picked.from === from ? picked.id : linked;
  const sel = wanted != null && byId.has(wanted) ? wanted : null;
  const back = useRef<string | null>(null);
  const pick = (id: string | null) => {
    if (id === null) {
      back.current = sel;
      setOpen(false);
    }
    setPicked({ from, id });
  };
  const rowLinked = item != null && item !== TABLE_ROW && item !== sel && linked === sel && !PLUGINS.some((p) => pluginKey(p.id) === item);
  const tab = turned && turned.from === from ? turned.tab : rowLinked ? 'set' : null;
  const [making, setMaking] = useState(false);

  const [page, box] = usePageSize();
  const cover = sel !== null && covers(box.w);
  const mode = open && !cover ? 'full' : cover ? 'cover' : 'side';
  const side = sel === null || cover ? 0 : sideWidth(box.w);
  const tree = useMemo(() => treeLayout(entries, box, side, brief), [entries, box, side, brief]);

  const lang = i18n.language;
  const nodes = useMemo(
    (): CanvasNodeSpec[] =>
      graph.nodes.map(({ id, state, first }): CanvasNodeSpec => {
        const entry = byId.get(id)!, place = tree.at[id]!, off = moved[id] ?? { x: 0, y: 0 };
        const tag = first !== null ? t('featureBoard.first', { name: nameOf(first, byId.get(first)?.user) }) : state === 'warn' ? warnings.get(id)! : null;
        return {
          id,
          ...place,
          x: Math.round(place.x + off.x * tree.step.x),
          y: Math.round(place.y + off.y * tree.step.y),
          edge: tree.badge / 2 + 2,
          state,
          label: t('featureBoard.nodeLabel', { name: nameOf(id, entry.user), state: tag ?? t(`featureBoard.state.${state}`) }),
          // The narrowest card has room on its edge for one of the two.
          ...(entry.user && !(tree.size === 'mini' && tag !== null) ? { badge: t('featureBoard.plugin') } : {}),
          children: <NodeBody entry={entry} state={state} tag={tag} size={tree.size} brief={brief} />,
        };
      }),
    // `lang`: the text again in another display language.
    [graph, tree, moved, lang, byId, warnings, brief],
  );
  const groups = useMemo(
    (): CanvasGroupProps[] =>
      FRAMES.flatMap(({ id, members, tone }) => {
        const shown = members.filter((m) => byId.has(m));
        return shown.length ? [{ id, members: shown, tone, title: t(`featureBoard.sections.${id}`), count: `${shown.filter(on).length}/${shown.length}` }] : [];
      }),
    [byId, on, lang],
  );
  const joins = useMemo((): CanvasJoinSpec[] => graph.joins.map((j) => ({ ...j, label: t('featureBoard.orMark') })), [graph, lang]);
  const legend = useMemo(
    (): CanvasLegendItem[] => [
      ...(['lit', 'off', 'warn', 'wait'] as const).map((s) => ({ mark: `node:${s}` as const, label: t(`featureBoard.state.${s}`) })),
      { mark: 'lit', label: t('featureBoard.legend.lit'), sep: true },
      { mark: 'ready', label: t('featureBoard.legend.ready') },
      { mark: 'wait', label: t('featureBoard.legend.wait') },
      { mark: 'link', label: t('featureBoard.legend.link') },
      { mark: 'join', label: t('featureBoard.legend.join') },
    ],
    [lang],
  );
  const move = (moves: Record<string, CanvasPoint>) =>
    setMoved({ ...moved, ...Object.fromEntries(Object.entries(moves).map(([id, p]) => [id, { x: (p.x - tree.at[id]!.x) / tree.step.x, y: (p.y - tree.at[id]!.y) / tree.step.y }])) });

  // Closed, the focus goes back to the node, which a covering panel hides until then.
  useEffect(() => {
    if (sel !== null || back.current === null) return;
    [...(page.current?.querySelectorAll<HTMLElement>('[data-node]') ?? [])].find((n) => n.dataset.node === back.current)?.focus();
    back.current = null;
  }, [sel]);
  // Esc in the details folds them, then closes them, before the command bar's Esc leaves the page.
  const closeSide = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Escape' || e.defaultPrevented || pageKeysOff(e.nativeEvent)) return;
    e.preventDefault();
    if (mode === 'full') setOpen(false);
    else pick(null);
  };
  const entry = sel === null ? undefined : byId.get(sel);
  const frame = {
    mode, brief, tab,
    onTab: (next: DetailTab) => setTurned({ from, tab: next }),
    onOpen: setOpen,
    onClose: () => pick(null),
  } as const;

  return (
    <>
      <PageHeaderSlot
        right={
          <span className={styles.head}>
            <GameSeg size="sm" width="auto" label={t('featureBoard.amount.label')} value={text} onChange={(v) => setText(v as typeof text)} options={(['brief', 'full'] as const).map((v) => ({ value: v, label: t(`featureBoard.amount.${v}`) }))} />
            <span className={styles.count}>
              <Trans t={t} i18nKey="featureBoard.count" values={{ on: entries.filter((e) => on(e.id)).length, total: entries.length }} components={{ n: <b className={styles.num} /> }} />
            </span>
            <Btn size="sm" variant="secondary" onClick={() => setMaking(true)}>
              {t('userPlugins:form.key')}
            </Btn>
            <PluginImport on={on} onInstalled={pick} />
          </span>
        }
      />
      {making && <PluginForm on={on} onClose={() => setMaking(false)} onSaved={(id) => (setMaking(false), pick(id))} />}
      <div ref={page} className={styles.board} data-picked={sel ?? undefined} style={{ '--side': `${side}px` } as CSSProperties}>
        <div
          className={styles.canvas}
          data-guide="features-canvas"
          data-size={tree.size}
          data-under={(sel !== null && mode !== 'side') || undefined}
          style={{ '--line': `${tree.line}px`, '--badge': `${tree.badge}px` } as CSSProperties}
        >
          <Canvas
            label={t('common:nav.features')}
            nodes={nodes}
            wires={graph.wires}
            joins={joins}
            groups={groups}
            links={graph.links}
            framePad={tree.pad}
            selected={sel}
            onSelect={pick}
            onMove={move}
            onArrange={() => setMoved({})}
            legend={legend}
          />
        </div>
        {entry && (
          // A click in the details picks their node: a switch turned there does not move a link's row to its other card.
          <aside className={styles.side} aria-label={nameOf(entry.id, entry.user)} data-mode={mode} data-guide="features-detail" onClickCapture={() => pick(entry.id)} onKeyDown={closeSide}>
            {entry.user ? (
              <PluginDetail key={entry.id} entry={{ ...entry, user: entry.user }} graph={graph} items={entries} on={on} frame={frame} onPick={pick} onRemoved={() => pick(null)} />
            ) : (
              <FeatureDetail key={entry.id} id={entry.id as PluginId} graph={graph} items={entries} on={on} services={services} components={components} frame={frame} asked={item === TABLE_ROW} onPick={pick} />
            )}
          </aside>
        )}
      </div>
    </>
  );
}
