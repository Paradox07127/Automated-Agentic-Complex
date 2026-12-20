// What each node of the motion graph shows inside the shared canvas plate.
import i18next from '../../../i18n';
import { labelTable } from '../../../features/labelTable';
import { GridHatch, KitGlyph } from '../../../ui/game';
import type { CanvasGroupProps, CanvasNodeSpec, CanvasWire } from '../../../ui/canvas';
import { baseLabel, lengthText } from './chainPath';
import type { MotionGraph } from './graph';
import { stanceWord, triggerName, triggerWhen, type GraphLayout, type GraphNode } from './layout';
import type { GraphIndex } from './chainPath';
import { rangeText, secText, segTime } from './timing';
import styles from './MotionGraph.module.css';

export interface NodeText {
  g: MotionGraph;
  ix: GraphIndex;
  labelOf: (chain: string) => string;
  nameOf: (clip: string) => string;
  groupTitle: (id: string) => string;
  chainOn: (chain: string) => boolean;
}

/** A joint's gap in cm to one decimal; unmeasured in words. */
export const cm = (gap: number | null | undefined) => (gap == null ? i18next.t('motions:shared.unmeasured') : `${Math.round(gap * 10) / 10} cm`);

/** The sprite a clip node's head carries: the dumbbell for a game clip, the eye for an import, the star for one she made. */
const ORIGIN_ICON = { game: 'icon_profile_barbell', imported: 'icon_explore', generated: 'icon_mail_star' } as const;

const SHORT: Record<string, string> = labelTable(['stand', 'sit', 'floor', 'lie'] as const, (id) => i18next.t(`motions:graph.stanceShort.${id}`));
const shortStance = (s: string | undefined) => (s == null ? '—' : (SHORT[s] ?? stanceWord(s)));

/** 站 › 坐, each side in its stance colour; `only` shows one stance. */
export function Poses({ from, to, only }: { from: string | undefined; to?: string | undefined; only?: boolean }) {
  return (
    <span className={styles.pz}>
      <i data-stance={from}>{shortStance(from)}</i>
      {!only && (
        <>
          ›<i data-stance={to}>{shortStance(to)}</i>
        </>
      )}
    </span>
  );
}

/** The word a stance's idle loop goes by on its base node: the hub's 主站姿, else how she waits in it. */
const restWord = (hub: boolean, stance: string | undefined) =>
  hub ? i18next.t('motions:graph.hub') : i18next.t(`motions:graph.restAs.${stance === 'sit' || stance === 'floor' ? stance : 'stand'}`);

/** What a gap asks to be dragged in: a stand-up out of sitting, a sit-down into it, else a transition. */
const gapWhat = (from: string | undefined, to: string | undefined) => (to === 'stand' && from !== 'stand' ? 'up' : to !== 'stand' && from === 'stand' ? 'down' : 'other');

function spec(n: GraphNode, x: NodeText): CanvasNodeSpec {
  const r = n.ref;
  const box = { id: n.id, x: n.x, y: n.y, w: n.w, h: n.h, ports: n.ports };
  if (r.kind === 'trigger') {
    const name = triggerName(r.pool, x.groupTitle);
    const when = triggerWhen(r.pool);
    return {
      ...box,
      shape: 'trigger',
      label: i18next.t('motions:graph.triggerLabel', { name }),
      children: (
        <span className={styles.trig} title={[name, when].filter(Boolean).join('\n')}>
          <KitGlyph name="watch_electricity_icon" size={18} />
          <span className={styles.trigText}>
            <b>{name}</b>
            {when && <small>{when}</small>}
          </span>
        </span>
      ),
    };
  }
  if (r.kind === 'base') {
    const clip = x.ix.clips.get(r.base.clip);
    const name = baseLabel(r.base);
    const rest = restWord(r.base.hub, clip?.stance?.start);
    const loop = clip?.length_s != null ? i18next.t('motions:shared.loopTime', { time: secText(clip.length_s) }) : null;
    return {
      ...box,
      label: name,
      children: (
        <span className={styles.card} data-kind="base" title={[name, `${i18next.t('motions:graph.resident')} ${rest}`, loop].filter(Boolean).join('\n')}>
          <span className={styles.head}>
            <KitGlyph name="icon_charinfo" size={13} />
            <b>{name}</b>
          </span>
          <span className={styles.body}>
            <span className={styles.role}>{i18next.t('motions:graph.resident')}</span>
            {rest}
            <br />
            {loop && <span className={styles.num}>{loop}</span>}
          </span>
        </span>
      ),
    };
  }
  if (r.kind === 'seg') {
    const clip = x.ix.clips.get(r.seg.clip);
    const name = x.nameOf(r.seg.clip);
    const len = lengthText(r.seg);
    const origin = clip?.origin ?? 'game';
    const start = clip?.stance?.start;
    const small =
      r.seg.loop && r.seg.hold_range_s
        ? i18next.t('motions:shared.holdTime', { time: rangeText(r.seg.hold_range_s) })
        : r.seg.loop
          ? null
          : origin === 'game'
            ? i18next.t('motions:graph.cut.whole')
            : r.brokenIn
              ? i18next.t(`motions:graph.startsAs.${start === 'sit' || start === 'floor' ? start : 'stand'}`)
              : null;
    return {
      ...box,
      state: x.chainOn(r.chain) ? 'off' : 'lock',
      label: i18next.t('motions:graph.segLabel', { name, role: r.role, length: len }),
      children: (
        <span className={styles.card} data-kind="seg" data-origin={origin} data-loop={r.seg.loop || undefined} title={[name, `${r.role} ${len}`, small].filter(Boolean).join('\n')}>
          {r.seg.loop && <GridHatch className={styles.loopHatch} />}
          <span className={styles.head}>
            <KitGlyph name={ORIGIN_ICON[origin]} size={13} />
            <b>{name}</b>
            {origin === 'game' && <KitGlyph name="icon_lock_01" size={10} />}
          </span>
          <span className={styles.body}>
            <span className={styles.role}>{r.role}</span>
            <span className={styles.num}>{len}</span>
            {small && (
              <>
                <br />
                <small>{small}</small>
              </>
            )}
          </span>
        </span>
      ),
    };
  }
  if (r.kind === 'gap') {
    const from = x.ix.clips.get(r.junction.from)?.stance?.end;
    const to = x.ix.clips.get(r.junction.to)?.stance?.start;
    return {
      ...box,
      shape: 'gap',
      label: i18next.t('motions:graph.gapLabel', { pose: `${stanceWord(from)} › ${stanceWord(to)}` }),
      children: (
        <span className={styles.gapBody}>
          <b>
            <KitGlyph name="icon_btn_lv3_warn" size={13} />
            {i18next.t('motions:graph.gap')}
          </b>
          {r.index > 0 && <span>{i18next.t(`motions:graph.gapDrop.${gapWhat(from, to)}`)}</span>}
          <Poses from={from} to={to} />
        </span>
      ),
    };
  }
  const name = r.back ? baseLabel(r.back.base) : null;
  return {
    ...box,
    shape: 'pill',
    label: name ? i18next.t('motions:graph.backTo', { name }) : i18next.t('motions:strip.noBack'),
    children: name ? (
      <>
        {i18next.t('motions:graph.returnTag')}
        <b>{name}</b>
      </>
    ) : (
      i18next.t('motions:strip.noBack')
    ),
  };
}

/** A joint end's name: a base clip's stance, else the clip's. */
export const endName = (c: string, x: Pick<NodeText, 'ix' | 'nameOf'>) => {
  const b = x.ix.bases.get(c);
  return b ? baseLabel(b) : x.nameOf(c);
};

/** The canvas's nodes, wires and chain frames for one laid-out view; the wires of chain `hot` carry their gap. */
export function canvasOf(l: GraphLayout, x: NodeText, hot: string | null) {
  // The back pill of the chain on show rings yellow with its path.
  const nodes = l.nodes.map((n) => (n.ref.kind === 'back' && n.ref.chain === hot ? { ...spec(n, x), state: 'lit' as const } : spec(n, x)));
  const wires: CanvasWire[] = l.wires.map((w) => {
    const hard = w.state === 'hard';
    const j = w.junction;
    const ends = j ? { from: endName(j.from, x), to: endName(j.to, x) } : null;
    const lit = w.chain != null && w.chain === hot && w.state === 'lit';
    return {
      from: w.from,
      to: w.to,
      state: w.state,
      ...(lit ? { tone: 'accent' as const } : w.tone ? { tone: w.tone } : {}),
      ...(ends ? { label: i18next.t(hard ? 'motions:graph.wire.hardLabel' : 'motions:graph.wire.label', ends) } : {}),
      ...(w.gap !== undefined && (hard || lit)
        ? {
            slot: hard ? i18next.t('motions:graph.hardSlot', { gap: cm(w.gap) }) : cm(w.gap),
          }
        : {}),
    };
  });
  const groups: CanvasGroupProps[] = l.frames.map((f) => {
    const segs = l.nodes.flatMap((n) => (n.ref.kind === 'seg' && n.ref.chain === f.chain ? [n.ref.seg] : []));
    const timed = segs.every((s) => s.length_s != null || (s.loop && s.hold_range_s));
    const count = timed
      ? i18next.t('motions:graph.frameTimed', { count: f.segs, time: secText(segs.reduce((t, s) => t + segTime(s), 0)) })
      : i18next.t('motions:graph.frame', { count: f.segs });
    const back = l.nodes.find((n) => n.ref.kind === 'back' && n.ref.chain === f.chain);
    return {
      id: f.id,
      members: back ? [...f.members, back.id] : f.members,
      title: x.labelOf(f.chain),
      count,
    };
  });
  return { nodes, wires, groups };
}
