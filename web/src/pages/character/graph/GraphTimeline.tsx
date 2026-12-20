import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { getBridge, type ChainEdit } from '../../../bridge';
import type { Toast } from '../../../shell/feedback';
import { useLivePreview } from '../../../features/character/usePreview';
import { Icon, IconBtn } from '../../../ui';
import { baseLabel, type GraphIndex } from './chainPath';
import { BLEND_MAX } from './chainEdit';
import { DEFAULT_CROSSFADE_S, type GraphSeg, type MotionGraph } from './graph';
import { cm, endName } from './GraphNodes';
import { junctions } from './joints';
import type { GraphNode, GraphRef } from './layout';
import { failed } from '../operatorScene';
import { secText, segTime } from './timing';
import styles from './MotionGraph.module.css';

export interface GraphTimelineProps {
  character: string;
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
  /** The stage cannot play now: agentd is off or the character is switching. */
  blocked: boolean;
  toast: Toast;
}

/** One stretch of the 片段 lane, in seconds from the start. */
interface Block {
  id: string;
  at: number;
  time: number;
  /** null for the stance she waits in before and after the chain. */
  seg: GraphSeg | null;
  role: string | null;
  /** The blend into it, in seconds. */
  blend: number;
  gap: number | null;
  /** The pack gives no length: drawn a second wide and labelled unknown. */
  unknown: boolean;
}

/** Where `t` seconds sits along a lane `span` seconds wide: a share the stylesheet turns into a position. */
const at = (t: number, span: number): CSSProperties => ({ '--f': t / span }) as CSSProperties;
const wide = (t: number, span: number): CSSProperties => ({ '--w': t / span }) as CSSProperties;

/** 时间轴：左边舞台预览，右边选中的链按时间排开，三条轨：片段（混合斜三角、循环圈数）、衔接 cm、能不能打断（整段播完 / 一圈结束可走）。 */
export function GraphTimeline({ character, g, ix, edits, nodes, chain, picked, nameOf, labelOf, blocked, toast }: GraphTimelineProps) {
  const { t } = useTranslation('motions');
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  useLivePreview(stage, { character, action: undefined, blocked });
  const [now, setNow] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [loop, setLoop] = useState(true);
  const frame = useRef(0);
  useEffect(() => () => cancelAnimationFrame(frame.current), []);
  useEffect(() => {
    cancelAnimationFrame(frame.current);
    setPlaying(false);
    setNow(0);
  }, [chain]);

  // What the lanes draw: worked out again only when the chain or its edits change, not on each frame of the playhead.
  const lanes = useMemo(() => {
    if (chain == null) return null;
    const segs = nodes.flatMap((n) => (n.ref.kind === 'seg' && n.ref.chain === chain ? [{ id: n.id, ref: n.ref as Extract<GraphRef, { kind: 'seg' }> }] : []));
    if (segs.length === 0) return null;
    const js = junctions(g, ix, chain, edits);
    const entry = js.find((j) => j.where === 'entry');
    const exit = js.find((j) => j.where === 'exit');
    const inner = js.filter((j) => j.where === 'inner');
    const back = nodes.find((n) => n.ref.kind === 'back' && n.ref.chain === chain)?.ref;
    const rest = back?.kind === 'back' && back.back ? back.back : null;
    const blendOf = (b: number | null | undefined) => b ?? g.crossfade_s ?? DEFAULT_CROSSFADE_S;
    const blocks: Block[] = [];
    let clock = 0;
    if (entry) {
      const lead = blendOf(entry.blend);
      blocks.push({ id: 'in', at: 0, time: lead, seg: null, role: null, blend: 0, gap: null, unknown: false });
      clock = lead;
    }
    segs.forEach((n, i) => {
      const j = i === 0 ? entry : inner[i - 1];
      const unknown = n.ref.seg.length_s == null && !(n.ref.seg.loop && n.ref.seg.hold_range_s);
      const time = unknown ? 1 : segTime(n.ref.seg);
      blocks.push({ id: n.id, at: clock, time, seg: n.ref.seg, role: n.ref.role, blend: i === 0 ? blendOf(j?.blend) : blendOf(n.ref.seg.blend_in_s ?? j?.blend), gap: j?.gap ?? null, unknown });
      clock += time;
    });
    const total = clock;
    if (rest) blocks.push({ id: 'out', at: clock, time: blendOf(exit?.blend), seg: null, role: null, blend: blendOf(exit?.blend), gap: exit?.gap ?? null, unknown: false });
    const totalText = blocks.some((b) => b.unknown) ? t('graph.unknownTime') : secText(total);
    const joints = blocks.slice(1).filter((b) => b.gap != null);
    const span = Math.max(1, Math.ceil(total + (rest ? 0.1 : 0)));
    const ticks = Array.from({ length: span * 2 + 1 }, (_, i) => i / 2);
    const from = entry ? endName(entry.from, { ix, nameOf }) : null;
    const path = [...(from ? [from] : []), labelOf(chain), ...(rest ? [baseLabel(rest.base)] : [])];
    const note = t('graph.tl.note', { from: from ?? '', name: labelOf(chain), segs: segs.length <= 9 ? t(`graph.tl.count.${segs.length}` as 'graph.tl.count.1') : String(segs.length), back: rest ? baseLabel(rest.base) : '' });
    const clips = [...(entry ? [entry.from] : []), ...segs.map((n) => n.ref.seg.clip), ...(rest ? [rest.base.clip] : [])];
    return { blocks, total, totalText, joints, span, ticks, path, note, clips };
  }, [g, ix, chain, edits, nodes, t, nameOf, labelOf]);
  const picked0 = nodes.find((n) => n.id === picked)?.ref;
  const tag = picked0?.kind === 'seg' && picked0.chain === chain ? t('graph.tl.stageTag', { name: nameOf(picked0.seg.clip), role: picked0.role }) : chain ? labelOf(chain) : null;
  const preview = (
    <div ref={setStage} className={styles.pv} data-preview-stage="">
      <span className={styles.pvLabel}>{t('graph.tl.stage')}</span>
      {tag && <span className={styles.pvTag}>{tag}</span>}
    </div>
  );
  if (lanes == null) {
    return (
      <section className={styles.tl} aria-label={t('graph.timeline')} data-timeline="">
        {preview}
        <div className={styles.tlm}>
          <p className={styles.tlNone}>{t('graph.playPick')}</p>
        </div>
      </section>
    );
  }

  const { blocks, total, totalText, joints, span, ticks, path, note, clips } = lanes;

  const play = () => {
    if (playing) {
      cancelAnimationFrame(frame.current);
      setPlaying(false);
      return;
    }
    // The preview plays the path itself; the playhead only follows it.
    void getBridge()
      .avatar.preview.sequence({ clips, blend_s: clips.slice(1).map((_, i) => Math.min(BLEND_MAX, blocks[i + 1]?.blend ?? 0)) })
      .catch((e: unknown) => {
        cancelAnimationFrame(frame.current);
        setPlaying(false);
        failed(t('graph.tl.play'), toast)(e);
      });
    const start = performance.now() - now * 1000;
    setPlaying(true);
    const step = () => {
      const s = (performance.now() - start) / 1000;
      if (s >= total && !loop) {
        setNow(total);
        setPlaying(false);
        return;
      }
      setNow(s % total);
      frame.current = requestAnimationFrame(step);
    };
    frame.current = requestAnimationFrame(step);
  };

  return (
    <section className={styles.tl} aria-label={t('graph.timeline')} data-timeline="">
      {preview}
      <div className={styles.tlm}>
        <div className={styles.tlh}>
          <IconBtn icon={playing ? 'stop' : 'play'} shape="round" label={playing ? t('graph.tl.stop') : t('graph.tl.play')} disabled={blocked} onClick={play} />
          <IconBtn icon="sync" shape="disc" label={t('graph.tl.loop')} pressed={loop} onClick={() => setLoop(!loop)} />
          <span className={styles.tlPath} title={path.join(' › ')}>
            {path.map((x, i) => (
              <Fragment key={i}>
                {i > 0 && <em>›</em>}
                {x}
              </Fragment>
            ))}
          </span>
          <span className={styles.sp} />
          <span className={styles.tlNum}>
            {(Math.floor(now * 10) / 10).toFixed(1)}
            <small>{t('graph.tl.of', { total: totalText })}</small>
          </span>
          <span className={styles.speed} title={t('graph.tl.speed')}>
            1×
          </span>
        </div>
        <div className={styles.rul}>
          {ticks.map((s) => (
            <span key={s} style={at(s, span)} data-half={s % 1 !== 0 || undefined}>
              {s % 1 === 0 && <b>{s === span ? t('shared.sec', { n: s }) : s}</b>}
            </span>
          ))}
        </div>
        <div className={styles.lane} data-lane="clips">
          <span className={styles.laneLabel}>{t('graph.tl.clips')}</span>
          {blocks.map((b) => {
            const loopSeg = b.seg?.loop && b.seg.hold_range_s;
            const cycles = loopSeg && b.seg!.length_s ? Array.from({ length: Math.max(0, Math.ceil(b.time / b.seg!.length_s) - 1) }, (_, i) => (i + 1) * b.seg!.length_s!) : [];
            const what = b.seg && (loopSeg ? t('graph.tl.hold', { role: b.role ?? '', time: secText(b.time) }) : b.role);
            const when = b.seg && (loopSeg ? t('graph.tl.holdMid', { range: `${b.seg.hold_range_s![0]}–${b.seg.hold_range_s![1]}` }) : b.unknown ? t('graph.unknownTime') : secText(b.time));
            return (
              <div key={b.id} className={styles.blk} data-base={!b.seg || undefined} data-loop={loopSeg || undefined} data-on={b.id === picked || undefined} style={{ ...at(b.at, span), ...wide(b.time, span) }} title={b.seg ? `${what}\n${when}` : undefined}>
                {b.seg && (
                  <>
                    {what}
                    <small>{when}</small>
                  </>
                )}
                {cycles.map((c, i) => (
                  <i key={c} className={styles.cyc} style={{ '--c': c / b.time } as CSSProperties}>
                    <b>{i + 2}</b>
                  </i>
                ))}
              </div>
            );
          })}
          {blocks.slice(1).map((b) => (
            <i key={b.id} className={styles.bl} style={{ ...at(b.at, span), ...wide(b.blend, span) }} />
          ))}
        </div>
        <div className={styles.lane} data-lane="joints">
          <span className={styles.laneLabel}>{t('graph.tl.joints')}</span>
          {joints.map((b, i) => {
            const x = cm(b.gap);
            const next = joints[i + 1];
            return (
              <span key={b.id} className={styles.jt} style={{ ...at(b.at, span), ...(next ? wide(next.at - b.at, span) : null) }} title={x}>
                {x}
              </span>
            );
          })}
        </div>
        <div className={styles.lane} data-lane="cut">
          <span className={styles.laneLabel}>{t('graph.tl.cut')}</span>
          {blocks.map((b) => {
            if (!b.seg) return null;
            const once = !b.seg.loop;
            const notches = !once && b.seg.length_s ? Array.from({ length: Math.floor(b.time / b.seg.length_s) }, (_, i) => ((i + 1) * b.seg!.length_s!) / b.time) : [];
            const how = once ? t('graph.cut.whole') : t('graph.cut.loop');
            return (
              <div key={b.id} className={styles.cut} data-cut={once ? 'no' : 'yes'} style={{ ...at(b.at, span), ...wide(b.time, span) }} title={how}>
                {once && <Icon name="lock" size={12} />}
                <span>{how}</span>
                {notches.map((f) => (
                  <i key={f} className={styles.nt} style={{ '--c': f } as CSSProperties} />
                ))}
              </div>
            );
          })}
        </div>
        <i className={styles.ph} style={at(now, span)} />
        <p className={styles.tlf} title={note}>
          {note}
        </p>
      </div>
    </section>
  );
}
