import { useTranslation } from 'react-i18next';
import type { ChainEdit } from '../../../bridge';
import { baseLabel, type GraphIndex } from './chainPath';
import type { MotionGraph } from './graph';
import { endName } from './GraphNodes';
import { junctions } from './joints';
import type { GraphNode } from './layout';
import { secText, segTime } from './timing';
import styles from './MotionGraph.module.css';

export interface GraphTimelineProps {
  g: MotionGraph;
  ix: GraphIndex;
  edits: ChainEdit[];
  /** The view's nodes, as laid out. */
  nodes: GraphNode[];
  /** The chain the selection belongs to; null when none. */
  chain: string | null;
  /** The selected node's id. */
  picked: string | null;
  nameOf: (clip: string) => string;
  labelOf: (chain: string) => string;
}

interface Step {
  id: string;
  /** Before segment `at` for a missing transition; `at` itself for a segment. */
  order: number;
  role: string | null;
  name: string;
  /** Seconds it plays; null when the pack gives no length. */
  time: number | null;
  gap: boolean;
}

/** Seconds a segment plays: a held loop its hold, else its length; null when the pack gives neither. */
const playTime = (seg: Extract<GraphNode['ref'], { kind: 'seg' }>['seg']) => (seg.length_s == null && !(seg.loop && seg.hold_range_s) ? null : segTime(seg));

/** 时间轴：选中的链从哪个姿态进、按顺序播哪些片段各多久、回到哪里。 */
export function GraphTimeline({ g, ix, edits, nodes, chain, picked, nameOf, labelOf }: GraphTimelineProps) {
  const { t } = useTranslation('motions');
  if (chain == null) {
    return (
      <section className={styles.tl} aria-label={t('graph.timeline')} data-timeline="">
        <p className={styles.tlNone}>{t('graph.playPick')}</p>
      </section>
    );
  }
  const steps: Step[] = nodes
    .flatMap((n): Step[] => {
      const r = n.ref;
      if (r.kind === 'seg' && r.chain === chain) return [{ id: n.id, order: r.index, role: r.role, name: nameOf(r.seg.clip), time: playTime(r.seg), gap: false }];
      if (r.kind === 'gap' && r.chain === chain) return [{ id: n.id, order: r.index - 0.5, role: null, name: t('graph.gap'), time: null, gap: true }];
      return [];
    })
    .sort((a, b) => a.order - b.order);
  const timed = steps.filter((s) => !s.gap);
  const total = timed.some((s) => s.time == null) ? t('graph.unknownTime') : secText(timed.reduce((n, s) => n + s.time!, 0));
  const entry = junctions(g, ix, chain, edits).find((j) => j.where === 'entry');
  const back = nodes.find((n) => n.ref.kind === 'back' && n.ref.chain === chain)?.ref;
  const rest = back?.kind === 'back' && back.back ? baseLabel(back.back.base) : t('strip.noBack');
  const path = [...(entry ? [endName(entry.from, { ix, nameOf })] : []), labelOf(chain), rest];
  return (
    <section className={styles.tl} aria-label={t('graph.timeline')} data-timeline="">
      <div className={styles.tlHead}>
        <span className={styles.tlPath} title={path.join(' › ')}>
          {path.map((x, i) => (
            <span key={i}>
              {i > 0 && <em>›</em>}
              {x}
            </span>
          ))}
        </span>
        <span className={styles.tlTotal}>{total}</span>
      </div>
      <ol className={styles.tlLane}>
        {steps.map((s) => {
          const time = s.gap ? '' : s.time == null ? t('graph.unknownTime') : secText(s.time);
          return (
            <li
              key={s.id}
              className={styles.tlStep}
              data-step={s.gap ? 'gap' : 'seg'}
              data-on={s.id === picked || undefined}
              data-unknown={(!s.gap && s.time == null) || undefined}
              style={{ flexGrow: s.time ?? 1 }}
              title={[s.role, s.name, time].filter(Boolean).join(' ')}
            >
              {s.role && <b>{s.role}</b>}
              {s.name}
              {time && <small>{time}</small>}
            </li>
          );
        })}
      </ol>
    </section>
  );
}
