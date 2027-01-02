import { Fragment, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge, type AvatarAction, type ChainEdit, type ChainPlacement, type MotionOverrides, type MotionPoolEntry } from '../../../bridge';
import type { Toast } from '../../../shell/feedback';
import { Btn, Fold, Icon, IconBtn, KV, Pill, ReadIssue, SecHead, Select, Skel, Slider, Switch, type SliderProps } from '../../../ui';
import { GameSeg } from '../../../ui/game';
import { BLEND_MAX, candidates, fixBlend, poseGap } from './chainEdit';
import { baseLabel, gapBand, lengthText, type GraphIndex } from './chainPath';
import { DEFAULT_CROSSFADE_S, groupName, readFits, shortName, type MotionGraph } from './graph';
import { cm, endName } from './GraphNodes';
import { chainJoints, ghosts, type Junction } from './joints';
import { stanceWord, triggerName, triggerWhen, type GraphRef, type GraphWire } from './layout';
import { candidates as poolCandidates, OFTEN, oftenOf, refusal, weightOf, type Pool } from './pools';
import { rangeText, secText } from './timing';
import { editMark, withValue, type Marks } from './useGraphEdit';
import { failed } from '../operatorScene';
import styles from './MotionGraph.module.css';

export const MAX_ENTRIES = 64;
/** Clips offered to follow one. */
const FOLLOW_MAX = 12;
/** 单独预览 and 从图里拿掉 split the 224 px under the inspector's padding. */
const ACT_W = 108;

/** What both views of the editor show and change. */
export interface EditorCtx {
  g: MotionGraph;
  ix: GraphIndex;
  pools: Pool[];
  over: MotionOverrides;
  /** Why nothing can be changed now; null when it can. */
  lock: string | null;
  marks: Marks;
  nameOf: (clip: string) => string;
  entriesOf: (p: Pool) => MotionPoolEntry[];
  /** The action whose switch stops the chain; the chain itself when no action holds it. */
  actionOf: (chain: string) => AvatarAction | undefined;
  isOn: (a: AvatarAction) => boolean;
  /** Whether the switch that stops the chain is on; a chain without one is. */
  chainOn: (chain: string) => boolean;
  onSwitch: (a: AvatarAction, on: boolean) => void;
  /** useGraphEdit's. */
  change: (mark: string | null, next: MotionOverrides, drag?: boolean) => void;
  toast: Toast;
}

interface GraphCtx extends EditorCtx {
  edit: (e: ChainEdit) => Promise<boolean>;
}

const BAND_TONE = { 0: 'neutral', 1: 'success', 2: 'neutral', 3: 'warn', 4: 'danger' } as const;

/** agentd keeps the pack's blend into a clip of the game, whatever is stored for it. */
const blendInto = <P extends number | null>(c: GraphCtx, clip: string, pack: P): number | P =>
  ((c.ix.clips.get(clip)?.origin ?? 'game') === 'game' ? null : c.over.blend_in[clip]) ?? pack;

function Head({ tags, title, sub }: { tags: ReactNode; title: string; sub?: string | null }) {
  return (
    <div className={styles.ihead}>
      <span className={styles.tags}>{tags}</span>
      <h2 className={styles.ititle}>{title}</h2>
      {sub && <p className={styles.isub}>{sub}</p>}
    </div>
  );
}

/** Why the last change made with a control did not come about. */
export function Mark({ c, at }: { c: EditorCtx; at: string }) {
  return c.marks[at] ? <p className={styles.bad} role="alert">{c.marks[at]}</p> : null;
}

function Gap({ gap }: { gap: number | null | undefined }) {
  return (
    <Pill tone={BAND_TONE[gapBand(gap)]} size="md">
      {cm(gap)}
    </Pill>
  );
}

/** Clips to take, one row each: the name, then what `children` draws; `mark` names the row's data attribute. */
function Clips<T extends { clip: string }>({ c, of, mark, children }: { c: GraphCtx; of: T[]; mark: string; children: (x: T) => ReactNode }) {
  return (
    <div className={styles.list}>
      {of.map((x) => (
        <div key={x.clip} className={styles.entry} {...{ [`data-${mark}`]: x.clip }}>
          <span className={styles.ename}>{c.nameOf(x.clip)}</span>
          {children(x)}
        </div>
      ))}
    </div>
  );
}

/** Which of `edits`, offered in `g`, agentd would take. */
function useFits(g: MotionGraph, edits: ChainEdit[]) {
  const asked = useMemo(() => edits.map(editMark).join('\n\n'), [edits]);
  const q = useQuery({
    queryKey: ['character', 'motion-graph', g.character, 'fits', g.package_key, g.chain_links, asked],
    queryFn: () => readFits(g, edits),
    enabled: edits.length > 0,
    staleTime: Infinity,
  });
  const taken = useMemo(() => new Set(q.data && edits.flatMap((e, i) => (q.data[i] ? [editMark(e)] : []))), [q.data, edits]);
  return { issue: q, answered: edits.length === 0 || q.data !== undefined, has: (e: ChainEdit) => taken.has(editMark(e)) };
}

/** `clip`'s part of what `pool` draws, else that it is off; nothing where the pool never plays it. */
export function Share({ c, pool, clip }: { c: EditorCtx; pool: Pool; clip: string }) {
  const { t } = useTranslation('motions');
  if (refusal(c.g, c.ix, pool, clip) !== null) return null;
  const drawn = c.entriesOf(pool).filter((e) => c.chainOn(e.clip) && refusal(c.g, c.ix, pool, e.clip) === null);
  const mine = drawn.find((e) => e.clip === clip);
  return <span className={styles.share}>{mine ? `${Math.round((mine.weight / drawn.reduce((s, e) => s + e.weight, 0)) * 100)}%` : t('graph.off')}</span>;
}

/** How often `pool` draws `clip`, or why it never does; nothing where it is the only one. */
export function Often({ c, pool, clip }: { c: EditorCtx; pool: Pool; clip: string }) {
  const { t } = useTranslation('motions');
  const entries = c.entriesOf(pool);
  const mark = `often\n${pool.key}\n${clip}`;
  const why = refusal(c.g, c.ix, pool, clip);
  if (why !== null) return c.marks[mark] ? <Mark c={c} at={mark} /> : <p className={styles.bad}>{t('pool.wontPlay', { reason: why })}</p>;
  if (entries.length === 1) return <Mark c={c} at={mark} />;
  const pack = pool.clips.find((e) => e.clip === clip);
  const lockWhy = c.lock ?? pool.locked ?? undefined;
  return (
    <div className={styles.often}>
      <Slider
        label={t('graph.often.label', { name: c.nameOf(clip), pool: triggerName(pool) })}
        value={oftenOf(entries.find((e) => e.clip === clip)!.weight)}
        min={OFTEN.min}
        max={OFTEN.max}
        step={0.5}
        defaultValue={pack && oftenOf(pack.weight)}
        disabled={lockWhy != null}
        disabledReason={lockWhy}
        onChange={(v) => c.change(mark, withValue(c.over, 'pools', pool.key, entries.map((e) => (e.clip === clip ? { ...e, weight: weightOf(v) } : e))), true)}
      />
      <div className={styles.oftenMarks} aria-hidden="true">
        <span>{t('graph.often.rare')}</span>
        <span>{t('graph.often.normal')}</span>
        <span>{t('graph.often.common')}</span>
      </div>
      <Mark c={c} at={mark} />
    </div>
  );
}

/** A hold sent once it rests: agentd checks and draws her chains anew for each. */
function HoldSlider({ value, onRest, ...slider }: Omit<SliderProps, 'onChange'> & { onRest: (value: number) => Promise<boolean> }) {
  const [draft, setDraft] = useState<number | null>(null);
  const waiting = useRef<number | null>(null);
  const rest = useRef(onRest);
  rest.current = onRest;
  const send = () => {
    const v = waiting.current;
    if (v === null) return;
    waiting.current = null;
    // The graph shows it now, or what it had.
    void rest.current(v).then(() => setDraft((now) => (now === v ? null : now)));
  };
  useEffect(() => {
    const timer = setTimeout(send, 300);
    return () => clearTimeout(timer);
  }, [draft]);
  useEffect(() => send, []);
  return (
    <Slider
      {...slider}
      value={draft ?? value}
      onChange={(v) => {
        waiting.current = v;
        setDraft(v);
      }}
    />
  );
}

function TriggerPane({ c, pool }: { c: GraphCtx; pool: Pool }) {
  const { t } = useTranslation(['motions', 'common']);
  const entries = c.entriesOf(pool);
  const lockWhy = c.lock ?? pool.locked ?? undefined;
  const off = lockWhy != null;
  const mark = `pools\n${pool.key}`;
  const put = (next: MotionPoolEntry[] | null) => c.change(mark, withValue(c.over, 'pools', pool.key, next));
  const more = poolCandidates(c.g, c.ix, pool, entries);
  const full = entries.length >= MAX_ENTRIES;
  return (
    <div data-inspector="trigger">
      <Head tags={<Pill tone="paper">{t('graph.trigger')}</Pill>} title={triggerName(pool)} sub={triggerWhen(pool)} />
      {(pool.after_s || pool.interval_s || !!pool.no_repeat) && (
        <>
          <h3 className={styles.sec}>{t('graph.when.title')}</h3>
          <KV
            items={[
              ...(pool.after_s ? [{ key: t('graph.when.first'), value: t('loop.after', { range: rangeText(pool.after_s) }) }] : []),
              ...(pool.interval_s ? [{ key: t('graph.when.then'), value: t('loop.every', { range: rangeText(pool.interval_s) }) }] : []),
              ...(pool.no_repeat ? [{ key: t('graph.when.noRepeat'), value: t('graph.when.last', { count: pool.no_repeat }) }] : []),
            ]}
          />
        </>
      )}
      {pool.locked && <p className={styles.note}>{pool.locked}</p>}
      <SecHead title={t('graph.draws')} />
      {c.over.pools[pool.key] && !off && (
        <div>
          <Btn size="xs" icon="refresh" onClick={() => put(null)}>
            {t('common:actions.resetToDefault')}
          </Btn>
        </div>
      )}
      <Mark c={c} at={mark} />
      <div className={styles.list}>
        {entries.map((e) => (
          <div key={e.clip} className={styles.entry} data-entry={e.clip}>
            <span className={styles.ename}>{c.nameOf(e.clip)}</span>
            <Share c={c} pool={pool} clip={e.clip} />
            <IconBtn
              icon="del"
              size="sm"
              label={t('graph.remove', { name: c.nameOf(e.clip) })}
              disabled={off || entries.length <= 1}
              disabledReason={lockWhy ?? t('settings.keepOne')}
              onClick={() => put(entries.filter((x) => x.clip !== e.clip))}
            />
            <Often c={c} pool={pool} clip={e.clip} />
          </div>
        ))}
      </div>
      {!pool.locked && (
        <Select
          label={t('pool.addLabel', { name: triggerName(pool) })}
          value=""
          width={224}
          prefix={full ? t('shared.poolFull', { max: MAX_ENTRIES }) : more.length === 0 ? t('pool.noCandidates') : t('pool.add')}
          options={more.map((k) => ({ value: k, label: c.nameOf(k) }))}
          disabled={c.lock != null || full || more.length === 0}
          disabledReason={lockWhy}
          onChange={(k) => put([...entries, { clip: k, weight: 1 }])}
        />
      )}
    </div>
  );
}

function Band({ gap }: { gap: number | null | undefined }) {
  const { t } = useTranslation('motions');
  const b = gapBand(gap);
  return (
    <span className={styles.band} data-band={b}>
      {t(`graph.band.${b}`)}
    </span>
  );
}

const SWAPS = ['replace', 'insert'] as const;
const after = (chain: string, index: number, clip: string): ChainPlacement => ({ op: 'insert', chain, index: index + 1, clip });

function SegPane({ c, chain, index, count, role, seg }: { c: GraphCtx; chain: string; index: number; count: number; role: string; seg: Extract<GraphRef, { kind: 'seg' }>['seg'] }) {
  const { t } = useTranslation(['motions', 'character', 'common']);
  const [unit, setUnit] = useState<'sec' | 'loop'>('sec');
  const clip = seg.clip;
  const meta = c.ix.clips.get(clip);
  const lockWhy = c.lock ?? undefined;
  const off = lockWhy != null;
  const action = c.actionOf(chain);
  const { path, junctions: joints } = chainJoints(c.g, c.ix, chain);
  const into = joints.find((j) => j.to === clip);
  const out = joints.find((j) => j.from === clip);
  const pack = (index === 0 ? into?.blend : seg.blend_in_s) ?? c.g.crossfade_s ?? DEFAULT_CROSSFADE_S;
  const blend = blendInto(c, clip, pack);
  const range: [number, number] | null = (seg.hold_range_s ?? (meta?.hold_s != null ? [meta.hold_s, meta.hold_s] : null));
  const drawers = c.pools.filter((p) => c.entriesOf(p).some((e) => e.clip === chain));
  const origin = meta?.origin ?? 'game';
  const game = origin === 'game';
  const lock = <Icon name="lock" size={12} />;
  const { near, follow, edits } = useMemo(() => {
    const now = c.g.chains[chain]!.map((s) => s.clip);
    const near = index > 0 ? candidates(c.g, c.ix, now, index) : [];
    const follow = ghosts(c.g, c.ix, now.slice(0, count), index);
    return { near, follow, edits: [...near.flatMap((o) => SWAPS.map((op) => ({ op, chain, index, clip: o.clip }))), ...follow.map((x) => after(chain, index, x.clip))] };
  }, [c.g, c.ix, chain, index, count]);
  const fits = useFits(c.g, edits);
  const options = near
    .map((o) => {
      const ops = SWAPS.filter((op) => fits.has({ op, chain, index, clip: o.clip }));
      return { clip: o.clip, ops, gap: Math.max(...ops.map((op) => o[op])) };
    })
    .filter((o) => o.ops.length > 0)
    .sort((a, b) => (a.gap === b.gap ? (a.clip < b.clip ? -1 : 1) : a.gap - b.gap));
  const next = follow.filter((x) => fits.has(after(chain, index, x.clip))).slice(0, FOLLOW_MAX);
  const roleAt = (i: number) => path.segs[i]?.role ?? '';
  const inName = into && (into.where === 'inner' ? t('graph.fromRole', { role: roleAt(index - 1) }) : t('graph.fromBase', { name: endName(into.from, c) }));
  const outName = out && (out.where === 'inner' ? t('graph.toRole', { role: roleAt(index + 1) }) : t('graph.toBase', { name: endName(out.to, c) }));
  const len = seg.length_s;
  const unitOf = (s: number) => (unit === 'loop' && len ? Math.round((s / len) * 10) / 10 : Math.round(s * 100) / 100);
  const max = unit === 'loop' && len ? Math.max(1, Math.floor(10 / len)) : 10;
  const outOf = drawers.filter((p) => !p.locked && c.entriesOf(p).length > 1);
  // Dropped from only some of its triggers, the chain would stay in the graph through the others.
  const removeWhy = off ? lockWhy : outOf.length === 0 || outOf.length < drawers.length ? t('graph.cantRemove') : undefined;
  return (
    <div data-inspector="seg" className={styles.pinned}>
      <div className={styles.iscroll}>
        <Head
          tags={
            <>
              <Pill tone={game ? 'neutral' : 'accent'}>
                {game && lock}
                {t(`graph.origin.${origin}`)}
              </Pill>
              <Pill tone="neutral" dashed>
                {role}
              </Pill>
            </>
          }
          title={c.nameOf(clip)}
          sub={t('graph.segOf', { n: index + 1, count, name: groupName(meta?.group ?? '') })}
        />
        <h3 className={styles.sec}>
          {t('graph.clip')}
          <em>{t(game ? 'graph.gameFixed' : 'graph.ownTunable')}</em>
        </h3>
        <KV
          items={[
            { key: t('graph.length'), value: lengthText(seg), end: lock },
            { key: t('graph.poses'), value: `${stanceWord(meta?.stance?.start)} › ${stanceWord(meta?.stance?.end)}`, end: lock },
            game
              ? { key: t('graph.blendIn'), value: t('shared.sec', { n: blend.toFixed(2) }), end: lock }
              : {
                  key: t('graph.blendIn'),
                  end: (
                    <Slider
                      label={t('graph.blendIn')}
                      value={blend}
                      min={0}
                      max={BLEND_MAX}
                      step={0.05}
                      defaultValue={pack}
                      digits={2}
                      unit=" s"
                      disabled={off}
                      disabledReason={lockWhy}
                      onChange={(v) => c.change(`blend\n${clip}`, withValue(c.over, 'blend_in', clip, fixBlend(v)), true)}
                    />
                  ),
                },
            { key: t('graph.speed'), value: '1.0×', end: lock },
          ]}
        />
        <Mark c={c} at={`blend\n${clip}`} />
        {blendInto(c, clip, null) != null && !off && (
          <Btn size="xs" icon="refresh" onClick={() => c.change(`blend\n${clip}`, withValue(c.over, 'blend_in', clip, null))}>
            {t('common:actions.resetToDefault')}
          </Btn>
        )}
        {seg.loop && (
          <>
            <h3 className={styles.sec}>
              {t('graph.arrange')}
              <em>{t('graph.arrangeOnly')}</em>
            </h3>
            <div>
              <KV
                items={[
                  {
                    key: t('candidates.hold'),
                    end: range && (
                      <span className={styles.hold}>
                        <span className={styles.num}>{unitOf(range[0])}</span>–<span className={styles.num}>{unitOf(range[1])}</span>
                        {t(unit === 'loop' ? 'graph.unitLoop' : 'graph.unitSec')}
                      </span>
                    ),
                  },
                ]}
              />
              <div className={styles.rng}>
                {/* A move not saved yet goes out in the unit it was made in. */}
                <HoldSlider
                  key={unit}
                  label={t('candidates.holdLabel', { name: c.nameOf(clip) })}
                  value={unitOf(range ? (range[0] + range[1]) / 2 : 0)}
                  min={0}
                  max={max}
                  step={unit === 'loop' ? 1 : 0.5}
                  digits={unit === 'loop' ? 0 : 1}
                  disabled={off || game}
                  disabledReason={lockWhy ?? t('graph.gameKeeps')}
                  onRest={(v) => c.edit({ op: 'set', clip, hold: unit === 'loop' && len ? Math.round(v * len * 1e4) / 1e4 : v })}
                />
              </div>
              <Mark c={c} at={`hold\n${clip}`} />
              <div className={styles.ticks} aria-hidden="true">
                <span style={{ '--f': 0 } as CSSProperties}>0</span>
                <span style={{ '--f': 0.5 } as CSSProperties}>{max / 2}</span>
                <span>{`${max} ${t(unit === 'loop' ? 'graph.unitLoop' : 'graph.unitSec')}`}</span>
              </div>
              <KV
                items={[
                  {
                    key: t('graph.by'),
                    end: (
                      <GameSeg
                        size="xs"
                        width={104}
                        label={t('graph.by')}
                        value={unit}
                        disabled={!len}
                        disabledReason={`${t('graph.length')} ${t('graph.unknownTime')}`}
                        options={[
                          { value: 'sec', label: t('graph.bySec') },
                          { value: 'loop', label: t('graph.byLoop') },
                        ]}
                        onChange={(v) => setUnit(v as 'sec' | 'loop')}
                      />
                    ),
                  },
                ]}
              />
            </div>
          </>
        )}
        <h3 className={styles.sec}>{t('graph.joints')}</h3>
        <KV
          items={[
            ...(into ? [{ key: inName, value: <b>{cm(into.gap)}</b>, end: <Band gap={into.gap} /> }] : []),
            ...(out ? [{ key: outName, value: <b>{cm(out.gap)}</b>, end: <Band gap={out.gap} /> }] : []),
          ]}
        />
        <ReadIssue q={fits.issue} what={t('graph.title')} />
        {(fits.answered ? options : near).length > 0 && (
          <Fold label={t('graph.swap')} count={fits.answered ? options.length : undefined}>
            {!fits.answered && <Skel rows={2} still={fits.issue.isError} />}
            <Clips c={c} of={options} mark="cand">
              {(o) => (
                <>
                  <Gap gap={o.gap === Infinity ? null : o.gap} />
                  {o.ops.map((op) => ({ op, chain, index, clip: o.clip })).map((e) => (
                    <Fragment key={e.op}>
                      <Btn size="sm" variant="ghost" disabled={off} disabledReason={lockWhy} onClick={() => void c.edit(e)}>
                        {t(e.op === 'replace' ? 'candidates.replace' : 'graph.insertBefore')}
                      </Btn>
                      <Mark c={c} at={editMark(e)} />
                    </Fragment>
                  ))}
                </>
              )}
            </Clips>
          </Fold>
        )}
        {(fits.answered ? next : follow).length > 0 && (
          <Fold label={t('graph.follow')} count={fits.answered ? next.length : undefined}>
            {!fits.answered && <Skel rows={2} still={fits.issue.isError} />}
            <Clips c={c} of={next} mark="ghost">
              {(x) => (
                <>
                  <Gap gap={x.gap} />
                  <Btn size="sm" variant="ghost" disabled={off} disabledReason={lockWhy} onClick={() => void c.edit(after(chain, index, x.clip))}>
                    {t('candidates.insertAfter')}
                  </Btn>
                  <Mark c={c} at={editMark(after(chain, index, x.clip))} />
                </>
              )}
            </Clips>
          </Fold>
        )}
        <h3 className={styles.sec}>{t('graph.drawnBy')}</h3>
        <div className={styles.list}>
          {drawers.map((p) => (
            <div key={p.key} className={styles.entry}>
              <span className={styles.ename}>{triggerName(p)}</span>
              <Share c={c} pool={p} clip={chain} />
              <Often c={c} pool={p} clip={chain} />
            </div>
          ))}
        </div>
        {action && (
          <div className={styles.field}>
            <span className={styles.flabel}>{t('character:operator.switches')}</span>
            {action.requiredReason ? (
              <span className={styles.flabel}>{t('shared.required')}</span>
            ) : (
              <Switch label={action.label} checked={c.isOn(action)} disabled={off} disabledReason={lockWhy} onChange={(v) => c.onSwitch(action, v)} />
            )}
          </div>
        )}
        {action && <Mark c={c} at={`switch\n${action.id}`} />}
        <p className={styles.note}>
          <Icon name={game ? 'lock' : 'upload'} size={12} />
          <span>{t(game ? 'graph.gameNote' : 'graph.ownNote')}</span>
        </p>
      </div>
      <Mark c={c} at={`remove\n${chain}`} />
      <div className={styles.acts}>
        <Btn variant="ghost" size="sm" dense minWidth={ACT_W} disabled={off} disabledReason={lockWhy} onClick={() => void getBridge().avatar.preview.sequence({ clips: [clip], blend_s: [] }).catch(failed(t('graph.previewOne'), c.toast))}>
          {t('graph.previewOne')}
        </Btn>
        <Btn
          variant="secondary"
          size="sm"
          dense
          minWidth={ACT_W}
          disabled={removeWhy != null}
          disabledReason={removeWhy}
          onClick={() => c.change(`remove\n${chain}`, outOf.reduce((o, p) => withValue(o, 'pools', p.key, c.entriesOf(p).filter((e) => e.clip !== chain)), c.over))}
        >
          {t('graph.removeChain')}
        </Btn>
      </div>
    </div>
  );
}

function GapPane({ c, gap }: { c: GraphCtx; gap: Extract<GraphRef, { kind: 'gap' }> }) {
  const { t } = useTranslation('motions');
  const j = gap.junction;
  const from = c.ix.clips.get(j.from)?.stance?.end;
  const to = c.ix.clips.get(j.to)?.stance?.start;
  const edits = useMemo(() => {
    const inChain = new Set(c.g.chains[gap.chain]!.map((s) => s.clip));
    return gap.index === 0 ? [] : c.g.clips
      .filter((x) => !c.ix.bases.has(x.name) && !inChain.has(x.name) && x.stance?.start === from && x.stance?.end === to)
      .map((x): ChainPlacement => ({ op: 'insert', chain: gap.chain, index: gap.index, clip: x.name }));
  }, [c.g, c.ix, gap.chain, gap.index, from, to]);
  const fits = useFits(c.g, edits);
  const fixes = edits.filter(fits.has)
    .map((edit) => ({ clip: edit.clip, edit, a: poseGap(c.g, c.ix, j.from, edit.clip), b: poseGap(c.g, c.ix, edit.clip, j.to) }))
    .sort((p, q) => Math.max(p.a ?? Infinity, p.b ?? Infinity) - Math.max(q.a ?? Infinity, q.b ?? Infinity) || (p.clip < q.clip ? -1 : 1));
  return (
    <div data-inspector="gap">
      <Head tags={<Pill tone="danger">{t('graph.gap')}</Pill>} title={`${c.nameOf(j.from)} → ${c.nameOf(j.to)}`} sub={`${stanceWord(from)} › ${stanceWord(to)}`} />
      <p className={styles.bad}>{t('graph.gapNote', { name: c.nameOf(j.to) })}</p>
      {gap.index === 0 ? (
        <p className={styles.note}>{t('reasons.bad_index')}</p>
      ) : (
        <>
          <SecHead title={t('graph.fixes')} count={fits.answered ? fixes.length : undefined} />
          <ReadIssue q={fits.issue} what={t('graph.title')} />
          {!fits.answered && <Skel rows={2} still={fits.issue.isError} />}
          {fits.answered && fixes.length === 0 && <p className={styles.note}>{t('graph.noFix', { pose: `${stanceWord(from)} › ${stanceWord(to)}` })}</p>}
          <Clips c={c} of={fixes} mark="fix">
            {(f) => (
              <>
                <span className={styles.share}>
                  {cm(f.a)} / {cm(f.b)}
                </span>
                <Btn size="sm" variant="ghost" disabled={c.lock != null} disabledReason={c.lock ?? undefined} onClick={() => void c.edit(f.edit)}>
                  {t('graph.insert')}
                </Btn>
                <Mark c={c} at={editMark(f.edit)} />
              </>
            )}
          </Clips>
        </>
      )}
    </div>
  );
}

function WirePane({ c, chain, j, hard }: { c: GraphCtx; chain: string; j: Junction; hard: boolean }) {
  const { t } = useTranslation('motions');
  const via = j.where === 'exit' && c.ix.bridges.has(j.to) ? j.to : null;
  const blend = blendInto(c, j.to, j.blend);
  return (
    <div data-inspector="wire">
      <Head
        tags={
          <>
            <Pill tone="paper">{t('graph.joint')}</Pill>
            <Pill tone={hard ? 'warn' : 'success'}>{hard ? t('graph.sev.hard') : t('graph.legend.joined')}</Pill>
          </>
        }
        title={`${endName(j.from, c)} → ${endName(j.to, c)}`}
        sub={c.nameOf(chain)}
      />
      <KV
        items={[
          { key: t('graph.poses'), value: `${stanceWord(c.ix.clips.get(j.from)?.stance?.end)} › ${stanceWord(c.ix.clips.get(j.to)?.stance?.start)}` },
          { key: t('graph.wire.gap'), value: <Gap gap={j.gap} /> },
          { key: t('graph.blendIn'), value: blend != null ? secText(blend) : null, missing: t('graph.blendUnset') },
          { key: t('graph.wire.via'), value: via ? c.nameOf(via) : hard ? t('graph.wire.noViaHard') : t('graph.wire.noVia') },
        ]}
      />
    </div>
  );
}

export function GraphInspector({ c, sel, wire }: { c: GraphCtx; sel: GraphRef | null; wire: GraphWire | null }) {
  const { t } = useTranslation('motions');
  if (wire?.junction && wire.chain) return <WirePane c={c} chain={wire.chain} j={wire.junction} hard={wire.state === 'hard'} />;
  if (!sel) return <p className={styles.hint}>{t('graph.pickHint')}</p>;
  if (sel.kind === 'trigger') return <TriggerPane key={sel.pool.key} c={c} pool={sel.pool} />;
  if (sel.kind === 'seg') return <SegPane key={`${sel.chain}:${sel.index}`} c={c} {...sel} />;
  if (sel.kind === 'gap') return <GapPane c={c} gap={sel} />;
  if (sel.kind === 'base') {
    const clip = c.ix.clips.get(sel.base.clip);
    return (
      <div data-inspector="base">
        <Head tags={<Pill tone="paper">{t('graph.base')}</Pill>} title={baseLabel(sel.base)} sub={sel.base.hub ? t('graph.hub') : null} />
        <KV
          items={[
            { key: t('graph.clipName'), value: shortName(sel.base.clip) },
            { key: t('graph.length'), value: clip?.length_s != null ? t('shared.loopTime', { time: secText(clip.length_s) }) : null },
            { key: t('graph.poses'), value: `${stanceWord(clip?.stance?.start)} › ${stanceWord(clip?.stance?.end)}` },
          ]}
        />
      </div>
    );
  }
  const b = sel.back;
  const blend = b ? blendInto(c, b.via ?? b.base.clip, b.joint.blend) : null;
  return (
    <div data-inspector="back">
      <Head tags={<Pill tone="paper">{t('graph.returnTag')}</Pill>} title={b ? baseLabel(b.base) : t('strip.noBack')} sub={c.nameOf(sel.chain)} />
      {b && (
        <KV
          items={[
            { key: t('graph.joint'), value: <Gap gap={b.joint.gap} /> },
            { key: t('graph.blendIn'), value: blend != null ? secText(blend) : null, missing: t('graph.blendUnset') },
            ...(b.via ? [{ key: t('graph.via'), value: c.nameOf(b.via) }] : []),
          ]}
        />
      )}
    </div>
  );
}
