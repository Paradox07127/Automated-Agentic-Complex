import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { WEIGHT_NORMAL } from '../../../../../protocol/ui-bridge/motion.mts';
import { getBridge, type AvatarAction, type ChainEdit, type MotionOverrides, type MotionPoolEntry } from '../../../bridge';
import type { MotionGroups } from '../../../bridge/motionGroups';
import type { Toast } from '../../../shell/feedback';
import { Btn, Fold, Icon, IconBtn, KV, Pill, SecHead, Select, Slider, Switch, type SliderProps } from '../../../ui';
import { GameSeg } from '../../../ui/game';
import { BLEND_MAX, candidates, fixBlend, poseGap, worst } from './chainEdit';
import { baseLabel, gapBand, lengthText, type GraphIndex } from './chainPath';
import { DEFAULT_CROSSFADE_S, shortName, type MotionGraph } from './graph';
import { cm, endName } from './GraphNodes';
import { chainJoints, ghosts, type Junction } from './joints';
import { stanceWord, triggerName, triggerWhen, type GraphRef, type GraphWire } from './layout';
import { isDance } from './library';
import { asWeight, candidates as poolCandidates, OFTEN, oftenOf, packEntries, weightOf, type Pool } from './pools';
import { rangeText, secText } from './timing';
import { withValue } from './useGraphEdit';
import { failed } from '../operatorScene';
import styles from './MotionGraph.module.css';

export const MAX_ENTRIES = 64;
/** 单独预览 and 从图里拿掉 split the 224 px under the inspector's padding. */
const ACT_W = 108;

export interface GraphCtx {
  g: MotionGraph;
  ix: GraphIndex;
  mg: MotionGroups | undefined;
  pools: Pool[];
  over: MotionOverrides;
  /** Why nothing can be changed now; null when it can. */
  lock: string | null;
  adjusted: Record<'pool' | 'blend_in', Record<string, string>>;
  /** Proposals hidden on this visit, `${pool}\n${clip}`. */
  dropped: ReadonlySet<string>;
  onDrop: (pool: string, clip: string) => void;
  nameOf: (clip: string) => string;
  groupTitle: (id: string) => string;
  entriesOf: (p: Pool) => MotionPoolEntry[];
  /** The action whose switch stops the chain; the chain itself when no action holds it. */
  actionOf: (chain: string) => AvatarAction | undefined;
  isOn: (a: AvatarAction) => boolean;
  onSwitch: (a: AvatarAction, on: boolean) => void;
  change: (key: string | null, next: MotionOverrides) => void;
  edit: (e: ChainEdit) => Promise<boolean>;
  toast: Toast;
}

const BAND_TONE = { 0: 'neutral', 1: 'success', 2: 'neutral', 3: 'warn', 4: 'danger' } as const;

const blendInto = <P extends number | null>(c: GraphCtx, clip: string, pack: P): number | P =>
  c.over.blend_in[clip] ?? pack;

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

/** `clip`'s part of `entries`' draws. */
const share = (entries: MotionPoolEntry[], clip: string) =>
  `${Math.round((entries.find((e) => e.clip === clip)!.weight / entries.reduce((s, e) => s + e.weight, 0)) * 100)}%`;

/** How often `pool` draws `clip`; nothing where it is the only one. */
function Often({ c, pool, clip }: { c: GraphCtx; pool: Pool; clip: string }) {
  const { t } = useTranslation('motions');
  const entries = c.entriesOf(pool);
  if (entries.length === 1) return null;
  const pack = packEntries(pool).find((e) => e.clip === clip);
  const lockWhy = c.lock ?? pool.locked ?? undefined;
  return (
    <div className={styles.often}>
      <Slider
        label={t('graph.often.label', { name: c.nameOf(clip), pool: triggerName(pool, c.groupTitle) })}
        value={oftenOf(entries.find((e) => e.clip === clip)!.weight)}
        min={OFTEN.min}
        max={OFTEN.max}
        step={0.5}
        defaultValue={pack && oftenOf(pack.weight)}
        disabled={lockWhy != null}
        disabledReason={lockWhy}
        onChange={(v) => c.change(`often\n${pool.key}\n${clip}`, withValue(c.over, 'pools', pool.key, entries.map((e) => (e.clip === clip ? { ...e, weight: weightOf(v) } : e))))}
      />
      <div className={styles.oftenMarks} aria-hidden="true">
        <span>{t('graph.often.rare')}</span>
        <span>{t('graph.often.normal')}</span>
        <span>{t('graph.often.common')}</span>
      </div>
    </div>
  );
}

/** A hold saved once it rests: each save writes her pack. */
function HoldSlider({ value, onSave, ...slider }: Omit<SliderProps, 'onChange'> & { onSave: (value: number) => Promise<boolean> }) {
  const [draft, setDraft] = useState<number | null>(null);
  const waiting = useRef<number | null>(null);
  const save = useRef(onSave);
  save.current = onSave;
  const send = () => {
    const v = waiting.current;
    if (v === null) return;
    waiting.current = null;
    // Her pack shows it now, or keeps what it had.
    void save.current(v).then(() => setDraft((now) => (now === v ? null : now)));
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
  const put = (next: MotionPoolEntry[] | null) => c.change(null, withValue(c.over, 'pools', pool.key, next));
  const more = poolCandidates(c.g, c.ix, pool.posture, entries);
  const full = entries.length >= MAX_ENTRIES;
  const mg = c.mg?.pools[pool.key];
  const pending = (mg?.proposal ?? []).filter((x) => !c.dropped.has(`${pool.key}\n${x.clip}`) && !entries.some((e) => e.clip === x.clip));
  return (
    <div data-inspector="trigger">
      <Head tags={<Pill tone="paper">{t('graph.trigger')}</Pill>} title={triggerName(pool, c.groupTitle)} sub={triggerWhen(pool)} />
      {(pool.after_s || pool.interval_s || pool.no_repeat) && (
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
      {c.adjusted.pool[pool.key] && <p className={styles.bad}>{t('pool.adjusted', { reason: c.adjusted.pool[pool.key]! })}</p>}
      <SecHead
        title={t('graph.draws')}
        count={pool.no_repeat ? t('settings.noRepeat', { count: pool.no_repeat }) : undefined}
        right={
          c.over.pools[pool.key] && !off && (
            <Btn size="xs" icon="refresh" onClick={() => put(null)}>
              {t('common:actions.resetToDefault')}
            </Btn>
          )
        }
      />
      <div className={styles.list}>
        {entries.map((e) => (
          <div key={e.clip} className={styles.entry} data-entry={e.clip}>
            <span className={styles.ename}>{c.nameOf(e.clip)}</span>
            <span className={styles.share}>{share(entries, e.clip)}</span>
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
          label={t('pool.addLabel', { name: triggerName(pool, c.groupTitle) })}
          value=""
          width={224}
          prefix={full ? t('shared.poolFull', { max: MAX_ENTRIES }) : more.length === 0 ? t('pool.noCandidates') : t('pool.add')}
          options={more.map((k) => ({ value: k, label: c.nameOf(k) }))}
          disabled={c.lock != null || full || more.length === 0}
          onChange={(k) => put([...entries, { clip: k, weight: WEIGHT_NORMAL }])}
        />
      )}
      {pending.length > 0 && (
        <Fold label={t('groups.suggested')} count={pending.length} defaultOpen>
          <Clips c={c} of={pending} mark="proposal">
            {(x) => (
              <>
                <Btn
                  size="sm"
                  variant="ghost"
                  disabled={off || full}
                  disabledReason={lockWhy ?? t('shared.poolFull', { max: MAX_ENTRIES })}
                  onClick={() => put([...entries, { clip: x.clip, weight: asWeight(x.weight) }])}
                >
                  {t('groups.accept')}
                </Btn>
                <Btn size="sm" variant="secondary" onClick={() => c.onDrop(pool.key, x.clip)}>
                  {t('groups.ignore')}
                </Btn>
              </>
            )}
          </Clips>
        </Fold>
      )}
      {mg && mg.rejected.length > 0 && (
        <Fold label={t('groups.rejected')} count={mg.rejected.length}>
          <KV items={mg.rejected.map((r) => ({ key: c.nameOf(r.clip), value: t(`groups.refused.${r.reason as 'no_return'}`, { defaultValue: r.reason }) }))} />
        </Fold>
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
  const now = c.g.chains[chain]!.map((s) => s.clip);
  const options = index > 0 ? candidates(c.g, c.ix, now, index).filter((o) => !isDance(c.ix.clips.get(o.clip)!)) : [];
  const after = ghosts(c.g, c.ix, now.slice(0, count)).filter((x) => x.at === index && !isDance(c.ix.clips.get(x.clip)!));
  const roleAt = (i: number) => path.segs[i]?.role ?? '';
  const inName = into && (into.where === 'inner' ? t('graph.fromRole', { role: roleAt(index - 1) }) : t('graph.fromBase', { name: endName(into.from, c) }));
  const outName = out && (out.where === 'inner' ? t('graph.toRole', { role: roleAt(index + 1) }) : t('graph.toBase', { name: endName(out.to, c) }));
  const len = seg.length_s;
  const unitOf = (s: number) => (unit === 'loop' && len ? Math.round((s / len) * 10) / 10 : s);
  const max = unit === 'loop' && len ? Math.ceil(10 / len) : 10;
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
          sub={t('graph.segOf', { n: index + 1, count, name: c.groupTitle(meta?.group ?? '') })}
        />
        {c.adjusted.blend_in[clip] && <p className={styles.bad}>{c.adjusted.blend_in[clip]}</p>}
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
                      onChange={(v) => c.change(`blend\n${clip}`, withValue(c.over, 'blend_in', clip, fixBlend(v)))}
                    />
                  ),
                },
            { key: t('graph.speed'), value: '1.0×', end: lock },
          ]}
        />
        {blendInto(c, clip, null) != null && !off && (
          <Btn size="xs" icon="refresh" onClick={() => c.change(null, withValue(c.over, 'blend_in', clip, null))}>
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
                <HoldSlider
                  label={t('candidates.holdLabel', { name: c.nameOf(clip) })}
                  value={unitOf(range ? (range[0] + range[1]) / 2 : 0)}
                  min={0}
                  max={max}
                  step={unit === 'loop' ? 1 : 0.5}
                  digits={unit === 'loop' ? 0 : 1}
                  disabled={off || game}
                  disabledReason={lockWhy ?? t('graph.gameKeeps')}
                  onSave={(v) => c.edit({ op: 'set', clip, hold: unit === 'loop' && len ? Math.round(v * len * 10) / 10 : v })}
                />
              </div>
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
        {options.length > 0 && (
          <Fold label={t('graph.swap')} count={options.length}>
            <Clips c={c} of={options} mark="cand">
              {(o) => (
                <>
                  <Gap gap={worst(o) === Infinity ? null : worst(o)} />
                  <Btn size="sm" variant="ghost" disabled={off} disabledReason={lockWhy} onClick={() => void c.edit({ op: 'replace', chain, index, clip: o.clip })}>
                    {t('candidates.replace')}
                  </Btn>
                  <Btn size="sm" variant="ghost" disabled={off} disabledReason={lockWhy} onClick={() => void c.edit({ op: 'insert', chain, index, clip: o.clip })}>
                    {t('graph.insertBefore')}
                  </Btn>
                </>
              )}
            </Clips>
          </Fold>
        )}
        {after.length > 0 && (
          <Fold label={t('graph.follow')} count={after.length}>
            <Clips c={c} of={after} mark="ghost">
              {(x) => (
                <>
                  <Gap gap={x.gap} />
                  <Btn size="sm" variant="ghost" disabled={off} disabledReason={lockWhy} onClick={() => void c.edit({ op: 'insert', chain, index: x.at + 1, clip: x.clip })}>
                    {t('candidates.insertAfter')}
                  </Btn>
                </>
              )}
            </Clips>
          </Fold>
        )}
        <h3 className={styles.sec}>{t('graph.drawnBy')}</h3>
        <div className={styles.list}>
          {drawers.map((p) => (
            <div key={p.key} className={styles.entry}>
              <span className={styles.ename}>{triggerName(p, c.groupTitle)}</span>
              <span className={styles.share}>{share(c.entriesOf(p), chain)}</span>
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
        <p className={styles.note}>
          <Icon name={game ? 'lock' : 'upload'} size={12} />
          <span>{t(game ? 'graph.gameNote' : 'graph.ownNote')}</span>
        </p>
      </div>
      <div className={styles.acts}>
        <Btn variant="ghost" size="sm" dense minWidth={ACT_W} onClick={() => void getBridge().avatar.preview.sequence({ clips: [clip], blend_s: [] }).catch(failed(t('graph.previewOne'), c.toast))}>
          {t('graph.previewOne')}
        </Btn>
        <Btn
          variant="secondary"
          size="sm"
          dense
          minWidth={ACT_W}
          disabled={removeWhy != null}
          disabledReason={removeWhy}
          onClick={() => c.change(null, outOf.reduce((o, p) => withValue(o, 'pools', p.key, c.entriesOf(p).filter((e) => e.clip !== chain)), c.over))}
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
  const inChain = new Set(c.g.chains[gap.chain]!.map((s) => s.clip));
  const fixes = c.g.clips
    .filter((x) => !isDance(x) && !c.ix.bases.has(x.name) && !inChain.has(x.name) && x.stance?.start === from && x.stance?.end === to)
    .map((x) => ({ clip: x.name, a: poseGap(c.g, c.ix, j.from, x.name), b: poseGap(c.g, c.ix, x.name, j.to) }))
    .sort((p, q) => Math.max(p.a ?? Infinity, p.b ?? Infinity) - Math.max(q.a ?? Infinity, q.b ?? Infinity) || (p.clip < q.clip ? -1 : 1));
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
          <Clips c={c} of={fixes} mark="fix">
            {(f) => (
              <>
                <span className={styles.share}>
                  {cm(f.a)} / {cm(f.b)}
                </span>
                <Btn size="sm" variant="ghost" disabled={c.lock != null} disabledReason={c.lock ?? undefined} onClick={() => void c.edit({ op: 'insert', chain: gap.chain, index: gap.index, clip: f.clip })}>
                  {t('graph.insert')}
                </Btn>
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
