// What each node of the motion graph shows inside the shared canvas plate.
import i18next from '../../../i18n';
import { Icon } from '../../../ui';
import type { CanvasGroupProps, CanvasNodeSpec, CanvasWire } from '../../../ui/canvas';
import { baseLabel, lengthText } from './chainPath';
import type { MotionGraph } from './graph';
import { stanceWord, triggerName, triggerWhen, type GraphLayout, type GraphNode } from './layout';
import type { GraphIndex } from './chainPath';
import { secText } from './timing';
import styles from './MotionGraph.module.css';

export interface NodeText {
  g: MotionGraph;
  ix: GraphIndex;
  labelOf: (chain: string) => string;
  nameOf: (clip: string) => string;
  groupTitle: (id: string) => string;
  chainOn: (chain: string) => boolean;
}

const cm = (gap: number | null | undefined) => (gap == null ? i18next.t('motions:shared.unmeasured') : `${Math.round(gap * 10) / 10} cm`);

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
        <span className={styles.trig}>
          <Icon name="bolt" size={16} />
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
    return {
      ...box,
      label: name,
      children: (
        <span className={styles.card} data-kind="base">
          <span className={styles.head}>{name}</span>
          <span className={styles.body} title={`${i18next.t('motions:graph.resident')} ${r.base.hub ? i18next.t('motions:graph.hub') : ''}`.trim()}>
            <span className={styles.role}>{i18next.t('motions:graph.resident')}</span>
            {r.base.hub ? i18next.t('motions:graph.hub') : null}
            <br />
            {clip?.length_s != null ? i18next.t('motions:shared.loopTime', { time: secText(clip.length_s) }) : null}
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
    const hold = r.seg.loop && r.seg.hold_range_s ? i18next.t('motions:shared.holdTime', { time: secText((r.seg.hold_range_s[0] + r.seg.hold_range_s[1]) / 2) }) : null;
    return {
      ...box,
      state: x.chainOn(r.chain) ? 'off' : 'lock',
      ...(origin !== 'game' ? { badge: i18next.t(`motions:graph.badge.${origin}`) } : {}),
      label: `${name}，${r.role}，${len}`,
      children: (
        <span className={styles.card} data-kind="seg" data-origin={origin} data-loop={r.seg.loop || undefined}>
          <span className={styles.head}>{name}</span>
          <span className={styles.body} title={`${r.role} ${len}`}>
            <span className={styles.role}>{r.role}</span>
            {len}
            {hold && (
              <>
                <br />
                <small>{hold}</small>
              </>
            )}
          </span>
        </span>
      ),
    };
  }
  if (r.kind === 'gap') {
    const from = stanceWord(x.ix.clips.get(r.junction.from)?.stance?.end);
    const to = stanceWord(x.ix.clips.get(r.junction.to)?.stance?.start);
    return {
      ...box,
      shape: 'gap',
      label: i18next.t('motions:graph.gapLabel', { pose: `${from} › ${to}` }),
      children: (
        <span className={styles.gapBody}>
          <b>
            <Icon name="warn" size={12} />
            {i18next.t('motions:graph.gap')}
          </b>
          {i18next.t('motions:graph.gapDrop')}
          <span>{`${from} › ${to}`}</span>
        </span>
      ),
    };
  }
  const name = r.back ? baseLabel(r.back.base) : i18next.t('motions:strip.noBack');
  return {
    ...box,
    label: i18next.t('motions:graph.backTo', { name }),
    children: (
      <span className={styles.back} title={i18next.t('motions:graph.backTo', { name })}>
        {i18next.t('motions:graph.backTo', { name })}
      </span>
    ),
  };
}

/** A joint end's name: a base clip's stance, else the clip's. */
export const endName = (c: string, x: Pick<NodeText, 'ix' | 'nameOf'>) => {
  const b = x.ix.bases.get(c);
  return b ? baseLabel(b) : x.nameOf(c);
};

/** The canvas's nodes, wires and chain frames for one laid-out view. */
export function canvasOf(l: GraphLayout, x: NodeText) {
  const nodes = l.nodes.map((n) => spec(n, x));
  const wires: CanvasWire[] = l.wires.map((w) => {
    const hard = w.state === 'hard';
    const j = w.junction;
    const ends = j ? { from: endName(j.from, x), to: endName(j.to, x) } : null;
    return {
      from: w.from,
      to: w.to,
      state: w.state,
      ...(w.tone ? { tone: w.tone } : {}),
      ...(ends ? { label: i18next.t(hard ? 'motions:graph.wire.hardLabel' : 'motions:graph.wire.label', ends) } : {}),
      ...(w.gap !== undefined && w.state !== 'missing' ? { slot: hard ? i18next.t('motions:graph.hardSlot', { gap: cm(w.gap) }) : cm(w.gap) } : {}),
    };
  });
  const groups: CanvasGroupProps[] = l.frames.map((f) => ({ id: f.id, members: f.members, title: x.labelOf(f.chain), count: i18next.t('motions:graph.segs', { count: f.segs }), dashed: true }));
  return { nodes, wires, groups };
}
