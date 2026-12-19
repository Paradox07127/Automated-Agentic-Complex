import type { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { MotionOverrides, MotionPoolEntry } from '../../../bridge';
import type { MotionGroups } from '../../../bridge/motionGroups';
import { Btn, Fold, IconBtn, KV, Pill, SecHead, Select, Slider, Switch, TextArea } from '../../../ui';
import { Stepper, WhiteCapsule } from '../../../ui/game';
import { BLEND_MAX, candidates, fixBlend, holdOf, poseGap, proposedSegs } from './chainEdit';
import { baseLabel, gapBand, lengthText, type GraphIndex } from './chainPath';
import { setBlend, setChain, setNote, setPool, withEdit, type GraphDraft } from './draft';
import { DEFAULT_CROSSFADE_S, shortName, type ChainRow, type MotionGraph } from './graph';
import { endName } from './GraphNodes';
import { ghosts, junctions, type Junction } from './joints';
import { stanceWord, triggerName, triggerWhen, type GraphRef, type GraphWire } from './layout';
import { isDance } from './library';
import { asWeight, candidates as poolCandidates, packEntries, type Pool } from './pools';
import { secText } from './timing';
import styles from './MotionGraph.module.css';

export const MAX_ENTRIES = 64;
const NOTE_MAX = 500;

/** What every part of the inspector reads and changes. */
export interface GraphCtx {
  g: MotionGraph;
  ix: GraphIndex;
  mg: MotionGroups | undefined;
  pools: Pool[];
  rows: ChainRow[];
  stored: MotionOverrides;
  draft: GraphDraft;
  /** Why nothing can be changed now; null when it can. */
  lock: string | null;
  adjusted: Record<'chain' | 'pool' | 'blend_in', Record<string, string>>;
  /** Proposals hidden on this visit, `${pool}\n${clip}`. */
  dropped: ReadonlySet<string>;
  onDrop: (pool: string, clip: string) => void;
  /** A chain's name: the action it plays as, else its first clip's. */
  labelOf: (chain: string) => string;
  nameOf: (clip: string) => string;
  groupTitle: (id: string) => string;
  entriesOf: (p: Pool) => MotionPoolEntry[];
  chainOn: (chain: string) => boolean;
  change: (f: (d: GraphDraft) => GraphDraft) => void;
  /** Inserts `clip` at `index` of `chain` and selects it. */
  insert: (chain: string, index: number, clip: string) => void;
}

const cm = (gap: number | null | undefined, unmeasured: string) => (gap == null ? unmeasured : `${Math.round(gap * 10) / 10} cm`);
const BAND_TONE = { 0: 'neutral', 1: 'success', 2: 'neutral', 3: 'warn', 4: 'danger' } as const;

function Head({ tags, title, sub }: { tags: ReactNode; title: string; sub?: string | null }) {
  return (
    <div className={styles.ihead}>
      <span className={styles.tags}>{tags}</span>
      <h2 className={styles.ititle}>{title}</h2>
      {sub && <p className={styles.isub}>{sub}</p>}
    </div>
  );
}

function Gap({ gap }: { gap: number | null | undefined }) {
  const { t } = useTranslation('motions');
  return (
    <Pill tone={BAND_TONE[gapBand(gap)]} size="md">
      {cm(gap, t('shared.unmeasured'))}
    </Pill>
  );
}

function TriggerPane({ c, pool }: { c: GraphCtx; pool: Pool }) {
  const { t } = useTranslation(['motions', 'common']);
  const entries = c.entriesOf(pool);
  const own = pool.key in c.draft.over.pools ? c.draft.over.pools[pool.key] : c.stored.pools[pool.key];
  const pack = new Map(packEntries(pool).map((e) => [e.clip, e.weight]));
  const total = entries.reduce((s, e) => s + e.weight, 0);
  const off = c.lock != null || pool.locked != null;
  const lockWhy = c.lock ?? pool.locked ?? undefined;
  const put = (next: MotionPoolEntry[] | null) => c.change((d) => setPool(d, c.stored, pool.key, next));
  const more = poolCandidates(c.g, pool.posture, entries);
  const full = entries.length >= MAX_ENTRIES;
  const mg = c.mg?.pools[pool.key];
  const pending = (mg?.proposal ?? []).filter((x) => !c.dropped.has(`${pool.key}\n${x.clip}`) && !entries.some((e) => e.clip === x.clip));
  return (
    <div data-inspector="trigger">
      <Head tags={<Pill tone="paper">{t('graph.trigger')}</Pill>} title={triggerName(pool, c.groupTitle)} sub={triggerWhen(pool)} />
      {pool.locked && <p className={styles.note}>{pool.locked}</p>}
      {c.adjusted.pool[pool.key] && <p className={styles.bad}>{t('pool.adjusted', { reason: c.adjusted.pool[pool.key]! })}</p>}
      <SecHead
        title={t('graph.draws')}
        count={pool.no_repeat ? t('settings.noRepeat', { count: pool.no_repeat }) : undefined}
        right={own != null && !off ? <WhiteCapsule label={t('common:actions.resetToDefault')} icon="refresh" size="sm" onClick={() => put(null)} /> : undefined}
      />
      <div className={styles.list}>
        {entries.map((e, i) => (
          <div key={e.clip} className={styles.entry} data-entry={e.clip}>
            <span className={styles.ename}>{c.labelOf(e.clip)}</span>
            <span className={styles.share}>{total > 0 ? Math.round((e.weight / total) * 100) : 0}%</span>
            <Stepper
              label={t('pool.weight', { name: c.labelOf(e.clip) })}
              value={e.weight}
              min={1}
              max={100000}
              step={1}
              big={10}
              compact
              changed={pack.get(e.clip) !== e.weight}
              disabled={off}
              {...(lockWhy ? { disabledReason: lockWhy } : {})}
              onChange={(w) => put(entries.map((x, j) => (j === i ? { ...x, weight: w } : x)))}
            />
            <IconBtn
              icon="del"
              size="sm"
              label={t('graph.remove', { name: c.labelOf(e.clip) })}
              disabled={off || entries.length <= 1}
              {...(off || entries.length <= 1 ? { disabledReason: lockWhy ?? t('settings.keepOne') } : {})}
              onClick={() => put(entries.filter((x) => x.clip !== e.clip))}
            />
          </div>
        ))}
      </div>
      {!pool.locked && (
        <Select
          label={t('pool.addLabel', { name: triggerName(pool, c.groupTitle) })}
          value=""
          prefix={full ? t('shared.poolFull', { max: MAX_ENTRIES }) : more.length === 0 ? t('pool.noCandidates') : t('pool.add')}
          options={more.map((k) => ({ value: k, label: c.labelOf(k) }))}
          disabled={c.lock != null || full || more.length === 0}
          onChange={(k) => put([...entries, { clip: k, weight: 1 }])}
        />
      )}
      {pending.length > 0 && (
        <Fold label={t('groups.suggested')} count={pending.length} defaultOpen>
          <div className={styles.list}>
            {pending.map((x) => (
              <div key={x.clip} className={styles.entry} data-proposal={x.clip}>
                <span className={styles.ename}>{c.nameOf(x.clip)}</span>
                <Btn
                  size="sm"
                  variant="ghost"
                  disabled={off || full}
                  {...(off || full ? { disabledReason: lockWhy ?? t('shared.poolFull', { max: MAX_ENTRIES }) } : {})}
                  onClick={() => put([...entries, { clip: x.clip, weight: asWeight(x.weight) }])}
                >
                  {t('groups.accept')}
                </Btn>
                <Btn size="sm" variant="secondary" onClick={() => c.onDrop(pool.key, x.clip)}>
                  {t('groups.ignore')}
                </Btn>
              </div>
            ))}
          </div>
        </Fold>
      )}
      {mg && mg.rejected.length > 0 && (
        <Fold label={t('groups.rejected')} count={mg.rejected.length}>
          <KV look="row" items={mg.rejected.map((r) => ({ key: c.nameOf(r.clip), value: t(`groups.refused.${r.reason as 'no_return'}`, { defaultValue: r.reason }) }))} />
        </Fold>
      )}
    </div>
  );
}

function SegPane({ c, chain, index, count, role, seg }: { c: GraphCtx; chain: string; index: number; count: number; role: string; seg: Extract<GraphRef, { kind: 'seg' }>['seg'] }) {
  const { t } = useTranslation(['motions', 'common']);
  const clip = seg.clip;
  const meta = c.ix.clips.get(clip);
  const off = c.lock != null;
  const lockWhy = c.lock ?? undefined;
  const joints = junctions(c.g, c.ix, chain, c.draft.edits);
  const into = joints.find((j) => j.to === clip);
  const out = joints.find((j) => j.from === clip);
  const pack = (index === 0 ? into?.blend : seg.blend_in_s) ?? c.g.crossfade_s ?? DEFAULT_CROSSFADE_S;
  const blendKey = clip in c.draft.over.blend ? c.draft.over.blend[clip] : c.stored.blend_in[clip];
  const blend = blendKey ?? pack;
  const held = holdOf(c.draft.edits, clip);
  const hold = held !== undefined ? held : (meta?.hold_s ?? seg.hold_range_s?.[1] ?? null);
  const now = proposedSegs(c.g, c.ix, chain, c.draft.edits).map((s) => s.clip);
  const options = index > 0 ? candidates(c.g, c.ix, now, index).filter((o) => !isDance(c.ix.clips.get(o.clip)!)) : [];
  const after = index === count - 1 ? ghosts(c.g, c.ix, now.slice(0, count)).filter((x) => !isDance(c.ix.clips.get(x.clip)!)) : [];
  const row = c.rows.find((r) => r.key === chain);
  const on = c.chainOn(chain);
  const note = c.draft.over.notes[chain] ?? c.stored.notes?.[chain] ?? '';
  const drawers = c.pools.filter((p) => c.entriesOf(p).some((e) => e.clip === chain));
  const origin = meta?.origin ?? 'game';
  return (
    <div data-inspector="seg">
      <Head
        tags={
          <>
            <Pill tone={origin === 'game' ? 'paper' : 'accent'}>{t(`graph.origin.${origin}`)}</Pill>
            <Pill tone="neutral">{role}</Pill>
          </>
        }
        title={c.nameOf(clip)}
        sub={t('graph.segOf', { n: index + 1, count, name: c.labelOf(chain) })}
      />
      {c.adjusted.blend_in[clip] && <p className={styles.bad}>{c.adjusted.blend_in[clip]}</p>}
      <SecHead title={t('graph.clip')} />
      <KV
        look="row"
        items={[
          { key: t('graph.length'), value: lengthText(seg) },
          { key: t('graph.poses'), value: `${stanceWord(meta?.stance?.start)} › ${stanceWord(meta?.stance?.end)}` },
        ]}
      />
      <div className={styles.field}>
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
          onChange={(v) => c.change((d) => setBlend(d, c.stored, clip, fixBlend(v)))}
        />
        {blendKey != null && !off && <WhiteCapsule label={t('common:actions.resetToDefault')} icon="refresh" size="sm" onClick={() => c.change((d) => setBlend(d, c.stored, clip, null))} />}
      </div>
      {seg.loop && (
        <div className={styles.field}>
          <span className={styles.flabel}>{t('candidates.hold')}</span>
          <Stepper
            label={t('candidates.holdLabel', { name: c.nameOf(clip) })}
            value={hold ?? 0}
            min={0}
            max={600}
            step={0.5}
            big={2}
            digits={1}
            disabled={off}
            {...(lockWhy ? { disabledReason: lockWhy } : {})}
            onChange={(s) => c.change((d) => withEdit(d, { op: 'set', clip, hold: s }))}
          />
        </div>
      )}
      <SecHead title={t('graph.joints')} />
      <div className={styles.list}>
        {into && (
          <div className={styles.entry} data-joint="in">
            <span className={styles.ename}>{t('graph.from', { name: c.nameOf(into.from) })}</span>
            <Gap gap={into.gap} />
          </div>
        )}
        {out && (
          <div className={styles.entry} data-joint="out">
            <span className={styles.ename}>{t('graph.to', { name: c.nameOf(out.to) })}</span>
            <Gap gap={out.gap} />
          </div>
        )}
      </div>
      {options.length > 0 && (
        <Fold label={t('graph.swap')} count={options.length}>
          <div className={styles.list}>
            {options.map((o) => (
              <div key={o.clip} className={styles.entry} data-cand={o.clip}>
                <span className={styles.ename}>{c.nameOf(o.clip)}</span>
                <Gap gap={Math.max(o.before ?? Infinity, o.after ?? 0) === Infinity ? null : Math.max(o.before ?? 0, o.after ?? 0)} />
                <Btn size="sm" variant="ghost" disabled={off} {...(lockWhy ? { disabledReason: lockWhy } : {})} onClick={() => c.change((d) => withEdit(d, { op: 'replace', chain, index, clip: o.clip }))}>
                  {t('candidates.replace')}
                </Btn>
                <Btn size="sm" variant="ghost" disabled={off} {...(lockWhy ? { disabledReason: lockWhy } : {})} onClick={() => c.insert(chain, index, o.clip)}>
                  {t('graph.insertBefore')}
                </Btn>
              </div>
            ))}
          </div>
        </Fold>
      )}
      {after.length > 0 && (
        <Fold label={t('graph.follow')} count={after.length}>
          <div className={styles.list}>
            {after.map((x) => (
              <div key={x.clip} className={styles.entry} data-ghost={x.clip}>
                <span className={styles.ename}>{c.nameOf(x.clip)}</span>
                <Gap gap={x.gap} />
                <Btn size="sm" variant="ghost" disabled={off} {...(lockWhy ? { disabledReason: lockWhy } : {})} onClick={() => c.insert(chain, x.at + 1, x.clip)}>
                  {t('candidates.insertAfter')}
                </Btn>
              </div>
            ))}
          </div>
        </Fold>
      )}
      <SecHead title={t('graph.chain', { name: c.labelOf(chain) })} />
      {c.adjusted.chain[chain] && <p className={styles.bad}>{c.adjusted.chain[chain]}</p>}
      <div className={styles.field}>
        <span className={styles.flabel}>{t('chainDetail.whenDrawn')}</span>
        {row?.required ? (
          <span className={styles.note}>{t('shared.required')}</span>
        ) : (
          <Switch
            label={t('chainDetail.switchLabel', { name: c.labelOf(chain) })}
            checked={on}
            disabled={off}
            {...(lockWhy ? { disabledReason: lockWhy } : {})}
            onChange={(v) => c.change((d) => setChain(d, chain, v, c.stored.chains[chain] ?? row?.def ?? true))}
          />
        )}
      </div>
      <div className={styles.list}>
        {drawers.map((p) => {
          const entries = c.entriesOf(p);
          const e = entries.find((x) => x.clip === chain)!;
          const locked = p.locked != null || off;
          return (
            <div key={p.key} className={styles.entry} data-drawer={p.key}>
              <span className={styles.ename}>{triggerName(p, c.groupTitle)}</span>
              <Stepper
                label={t('graph.weightIn', { name: c.labelOf(chain), pool: triggerName(p, c.groupTitle) })}
                value={e.weight}
                min={1}
                max={100000}
                step={1}
                big={10}
                compact
                disabled={locked}
                {...(locked ? { disabledReason: lockWhy ?? p.locked! } : {})}
                onChange={(w) => c.change((d) => setPool(d, c.stored, p.key, entries.map((x) => (x.clip === chain ? { ...x, weight: w } : x))))}
              />
              <IconBtn
                icon="del"
                size="sm"
                label={t('graph.removeFrom', { name: triggerName(p, c.groupTitle) })}
                disabled={locked || entries.length <= 1}
                {...(locked || entries.length <= 1 ? { disabledReason: lockWhy ?? p.locked ?? t('settings.keepOne') } : {})}
                onClick={() => c.change((d) => setPool(d, c.stored, p.key, entries.filter((x) => x.clip !== chain)))}
              />
            </div>
          );
        })}
      </div>
      <TextArea
        label={t('shared.note')}
        value={note}
        rows={2}
        size="sm"
        maxLength={NOTE_MAX}
        placeholder={t('chainDetail.notePlaceholder')}
        disabled={off}
        {...(lockWhy ? { disabledReason: lockWhy } : {})}
        onChange={(v) => c.change((d) => setNote(d, c.stored, chain, v))}
      />
    </div>
  );
}

function GapPane({ c, gap }: { c: GraphCtx; gap: Extract<GraphRef, { kind: 'gap' }> }) {
  const { t } = useTranslation('motions');
  const j = gap.junction;
  const from = c.ix.clips.get(j.from)?.stance?.end;
  const to = c.ix.clips.get(j.to)?.stance?.start;
  const fixes = c.g.clips
    .filter((x) => !isDance(x) && !c.ix.bases.has(x.name) && x.stance?.start === from && x.stance?.end === to)
    .map((x) => ({ clip: x.name, a: poseGap(c.g, c.ix, j.from, x.name), b: poseGap(c.g, c.ix, x.name, j.to) }))
    .sort((p, q) => Math.max(p.a ?? Infinity, p.b ?? Infinity) - Math.max(q.a ?? Infinity, q.b ?? Infinity) || (p.clip < q.clip ? -1 : 1));
  const off = c.lock != null;
  return (
    <div data-inspector="gap">
      <Head tags={<Pill tone="danger">{t('graph.gap')}</Pill>} title={`${c.nameOf(j.from)} → ${c.nameOf(j.to)}`} sub={`${stanceWord(from)} › ${stanceWord(to)}`} />
      <p className={styles.bad}>{t('graph.gapNote', { name: c.nameOf(j.to) })}</p>
      {gap.index === 0 ? (
        <p className={styles.note}>{t('reasons.bad_index')}</p>
      ) : (
        <>
          <SecHead title={t('graph.fixes')} count={fixes.length} />
          {fixes.length === 0 && <p className={styles.note}>{t('graph.noFix', { pose: `${stanceWord(from)} › ${stanceWord(to)}` })}</p>}
          <div className={styles.list}>
            {fixes.map((f) => (
              <div key={f.clip} className={styles.entry} data-fix={f.clip}>
                <span className={styles.ename}>{c.nameOf(f.clip)}</span>
                <span className={styles.share}>
                  {cm(f.a, t('shared.unmeasured'))} / {cm(f.b, t('shared.unmeasured'))}
                </span>
                <Btn size="sm" variant="ghost" disabled={off} {...(off ? { disabledReason: c.lock! } : {})} onClick={() => c.insert(gap.chain, gap.index, f.clip)}>
                  {t('graph.insert')}
                </Btn>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/** A joint picked by its wire: its two ends, their poses, how far apart they are, and what passes between. */
function WirePane({ c, chain, j, hard }: { c: GraphCtx; chain: string; j: Junction; hard: boolean }) {
  const { t } = useTranslation('motions');
  const via = j.where === 'exit' && c.ix.bridges.has(j.to) ? j.to : null;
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
        sub={c.labelOf(chain)}
      />
      <KV
        look="row"
        items={[
          { key: t('graph.poses'), value: `${stanceWord(c.ix.clips.get(j.from)?.stance?.end)} › ${stanceWord(c.ix.clips.get(j.to)?.stance?.start)}` },
          { key: t('graph.wire.gap'), value: <Gap gap={j.gap} /> },
          { key: t('graph.blendIn'), value: j.blend != null ? secText(j.blend) : null },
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
          look="row"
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
  return (
    <div data-inspector="back">
      <Head tags={<Pill tone="paper">{t('graph.returnTag')}</Pill>} title={b ? baseLabel(b.base) : t('strip.noBack')} sub={c.labelOf(sel.chain)} />
      {b && (
        <KV
          look="row"
          items={[
            { key: t('graph.joint'), value: <Gap gap={b.joint.gap} /> },
            { key: t('graph.blendIn'), value: b.joint.blend != null ? secText(b.joint.blend) : null },
            ...(b.via ? [{ key: t('graph.via'), value: c.nameOf(b.via) }] : []),
          ]}
        />
      )}
    </div>
  );
}
