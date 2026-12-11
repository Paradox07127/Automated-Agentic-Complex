// 动作 → 编排: the current character's idle tiers and event pools from agentd's motion graph, overridden through
// avatar.motionOverrides; a chain's structure goes back to the pack through avatar.motionChain.
import { memo, useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge, type MotionOverrideAdjusted } from '../../../bridge';
import { motionGroups } from '../../../bridge/motionGroups';
import { ErrBar, Skel } from '../../../ui';
import { GameSeg, MicroLabel } from '../../../ui/game';
import { failure } from '../api';
import type { Toast } from '../../../features/character/feedback';
import { labelTable } from '../../../features/labelTable';
import i18next from '../../../i18n';
import { Candidates } from './Candidates';
import { ChainDetail } from './ChainDetail';
import { candidates, holdOf, proposedSegs, withJoints } from './chainEdit';
import { ChainEditBar } from './ChainEditBar';
import { bandText, chainPath, indexGraph, type GapBand } from './chainPath';
import { previewChain } from './chainPreview';
import { CommitBar } from './CommitBar';
import { EventGrid } from './EventGrid';
import { chainGroups, DEFAULT_CROSSFADE_S, readGraph, shortName, type ChainRow } from './graph';
import { ghosts, hardText, junctions, type Junction } from './joints';
import { LoopMap, stanceWord, tierName, type Lane } from './LoopMap';
import { MAX_ENTRIES, PoolRows } from './PoolRows';
import { asWeight, packEntries, poolsOf, POSTURE, type Pool } from './pools';
import { Counts, Outside, PoolProposals } from './Proposals';
import { useChainEdit } from './useChainEdit';
import { useMotionDraft } from './useMotionDraft';
import styles from './Chain.module.css';

export interface MotionSettingsProps {
  /** The host's current character, whose settings these are. */
  character: string;
  /** The host is switching characters: writes pause. */
  switching: boolean;
  offline: boolean;
  toast: Toast;
}

type Kind = MotionOverrideAdjusted['kind'];
type Mode = 'idle' | 'event';

const codeOf = (e: unknown) => (e as { code?: string } | null)?.code;
const hostText = (e: unknown) => i18next.t(codeOf(e) === 'not_implemented' ? 'motions:shared.notSupported' : 'motions:shared.rendererNoResponse');
/** Why a save was refused, by code. */
const SAVE_FAILED: Record<string, string> = labelTable(['failed', 'not_stored', 'character_changed'] as const, (id) => i18next.t(`motions:settings.saveFailed.${id}`));
const adjustedText = (r: MotionOverrideAdjusted['reason']) =>
  r === 'unknown_chain' ? i18next.t('motions:shared.noChain') : r === 'required' ? i18next.t('motions:shared.required') : i18next.t(`motions:settings.adjusted.${r}`);
const GROUPS_FAIL: Record<string, string> = labelTable(['not_current', 'motion_graph_missing'] as const, (id) => i18next.t(`motions:settings.groupsFail.${id}`));
const STANDBY: Record<string, string> = labelTable(['stand', 'sit', 'floor', 'boss'] as const, (id) => i18next.t(`motions:settings.standby.${id}`));
const BANDS: GapBand[] = [1, 2, 3, 4, 0];
const NO_JOINTS: Junction[] = [];
const tierNo = (p: Pool) => Number(/\d+$/.exec(p.key)?.[0] ?? 0);
/** Read once per character: what changes them here sets or invalidates them; a return to the window reads them again. */
const KEPT = { staleTime: Infinity, refetchOnWindowFocus: 'always' } as const;

// memo: the page draws again when the stage's action bar comes or goes, which changes nothing here.
export const MotionSettings = memo(function MotionSettings(p: MotionSettingsProps) {
  // Another character starts over: the draft, the open chain and the structure edits belong to the one left.
  return <Settings key={p.character} {...p} />;
});

function Settings({ character: id, switching, offline, toast }: MotionSettingsProps) {
  const { t } = useTranslation(['motions', 'common']);
  const qc = useQueryClient();
  const graph = useQuery({ queryKey: ['character', 'motion-graph', id], queryFn: () => readGraph(id), enabled: id !== '', ...KEPT });
  // Under 'character', so a package install or removal reads them again with the rest of her.
  const ovKey = ['character', 'motion-overrides', id];
  const ov = useQuery({ queryKey: ovKey, queryFn: () => getBridge().avatar.motionOverrides.get(id), enabled: id !== '', ...KEPT });
  const groups = useQuery({ queryKey: ['character', 'motion-groups', id], queryFn: () => motionGroups(id), enabled: id !== '', ...KEPT });
  // `${character}\n${pool}\n${clip}` of each proposal 不要 hid on this visit.
  const [dropped, setDropped] = useState<ReadonlySet<string>>(() => new Set());
  const d = useMotionDraft(ov.data);
  const ce = useChainEdit(id, graph.data?.package_key, toast, () => {
    void qc.invalidateQueries({ queryKey: ['character', 'motion-graph', id] });
    void qc.invalidateQueries({ queryKey: ['character', 'motion-groups', id] });
  });
  const [adjusted, setAdjusted] = useState<Record<Kind, Record<string, string>>>({ chain: {}, pool: {}, blend_in: {} });
  const [saving, setSaving] = useState(false);
  const [noPlay, setNoPlay] = useState(false);
  const [noSequence, setNoSequence] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [mode, setMode] = useState<Mode | null>(null);
  const [pick, setPick] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [segPick, setSegPick] = useState<number | null>(null);
  const g = graph.data;
  const ix = useMemo(() => (g ? indexGraph(g) : null), [g]);
  const rows = useMemo(() => (g ? chainGroups(g).flatMap((x) => x.rows) : []), [g]);
  const pools = useMemo(() => (g ? poolsOf(g, groups.data).filter((p) => !p.locked) : []), [g, groups.data]);
  const joints = useMemo(() => new Map(g && ix ? Object.keys(g.chains).map((k) => [k, junctions(g, ix, k, [])]) : []), [g, ix]);

  if (graph.isError) return <ErrBar message={t('settings.readGraphFailed', { reason: failure(graph.error).text })} onRetry={() => void graph.refetch()} />;
  if (g === null)
    return (
      <div className={styles.missing} role="status">
        {t('settings.noGraph')}
      </div>
    );
  if (ov.isError) return <ErrBar message={t('settings.readOverridesFailed', { reason: hostText(ov.error) })} onRetry={() => void ov.refetch()} />;
  const stored = ov.data;
  if (!g || !ix || !stored) return <Skel rows={6} label={t('settings.loading')} />;

  const byKey = new Map(rows.map((r) => [r.key, r]));
  const savedValue = (k: string) => stored.chains[k] ?? byKey.get(k)?.def ?? true;
  const value = (k: string) => d.draft.chains[k] ?? savedValue(k);
  const note = (k: string) => d.draft.notes[k] ?? stored.notes?.[k] ?? '';
  const blendIn = (clip: string) => (clip in d.draft.blend ? d.draft.blend[clip] : stored.blend_in[clip]) ?? undefined;
  const lock = offline ? t('shared.processNotRunning') : switching ? t('shared.switching') : null;
  // The draft is cleared when the save lands, so it takes no edits until then.
  const draftLock = lock ?? (saving ? t('settings.saving') : null);
  const labelOf = (clip: string) => byKey.get(clip)?.label ?? shortName(clip);
  const groupTitle = (x: string) => g.groups.find((y) => y.id === x)?.title ?? x;
  const jointsOf = (k: string) => joints.get(k) ?? NO_JOINTS;
  const own = (p: Pool) => (p.key in d.draft.pools ? (d.draft.pools[p.key] ?? null) : (stored.pools[p.key] ?? null));
  const entriesOf = (p: Pool) => own(p) ?? packEntries(p);
  const mg = groups.data;
  const pendingOf = (p: Pool) =>
    (mg?.pools[p.key]?.proposal ?? []).filter((x) => !dropped.has(`${id}\n${p.key}\n${x.clip}`) && !entriesOf(p).some((e) => e.clip === x.clip));
  const laneOf = (p: Pool): Lane => {
    const entries = entriesOf(p);
    const hard = entries.filter((e) => jointsOf(e.clip).some((j) => j.flags.includes(hardText()))).length;
    return { pool: p, n: entries.length, hard, changed: own(p) != null, bad: p.key in adjusted.pool, proposed: pendingOf(p).length };
  };
  const tiers = pools.filter((p) => p.kind === 'tier').sort((a, b) => tierNo(a) - tierNo(b));
  const events = pools.filter((p) => p.kind === 'event');
  const m: Mode = mode != null && (mode === 'event' ? events : tiers).length > 0 ? mode : tiers.length > 0 || events.length === 0 ? 'idle' : 'event';
  const shown = m === 'idle' ? tiers : events;
  const pool = shown.find((p) => p.key === pick) ?? shown[0];
  const choose = (key: string | null, next: Mode = m) => {
    setMode(next);
    setPick(key);
    setOpen(null);
    setSegPick(null);
  };

  const save = () => {
    const next = d.next(rows, value);
    /** The set is stored: the draft goes, and each entry the avatar did not take is marked. */
    const landed = (skipped: MotionOverrideAdjusted[]) => {
      qc.setQueryData(ovKey, next);
      d.clear();
      const marks: Record<Kind, Record<string, string>> = { chain: {}, pool: {}, blend_in: {} };
      for (const a of skipped) marks[a.kind][a.key] = a.kind === 'blend_in' ? t('shared.noClip') : adjustedText(a.reason);
      setAdjusted(marks);
    };
    setSaving(true);
    getBridge()
      .avatar.motionOverrides.set(id, next)
      .then(
        (reply) => {
          landed(reply.adjusted);
          const n = reply.adjusted.length;
          toast(n > 0 ? t('settings.savedSkipped', { count: n }) : t('common:status.saved'), n > 0 ? { severity: 'warning' } : undefined);
        },
        (e: unknown) => {
          if (codeOf(e) !== 'stored_not_applied') return toast(t('settings.saveFailedToast', { reason: SAVE_FAILED[codeOf(e) ?? ''] ?? hostText(e) }), { severity: 'danger' });
          landed([]);
          toast(t('pool.adjusted', { reason: t('shared.notSupported') }), { severity: 'warning' });
        },
      )
      .finally(() => setSaving(false));
  };

  const play = (r: ChainRow) =>
    void getBridge()
      .avatar.playChain(id, { start: r.key })
      .then(
        () => toast(t('settings.playing', { name: r.label })),
        (e: unknown) => {
          if (codeOf(e) === 'not_implemented') {
            setNoPlay(true);
            toast(t('settings.noPlay'), { severity: 'warning' });
          } else toast(t('settings.playFailed', { reason: codeOf(e) === 'unknown_action' ? t('shared.noChain') : t('shared.rendererNoResponse') }), { severity: 'danger' });
        },
      );

  const previewBlock = offline ? t('shared.processNotRunning') : noSequence ? t('settings.noSequence') : null;
  const preview = (label: string, clips: string[], blend_s: number[]) => {
    if (previewBlock) {
      toast(previewBlock, { severity: 'warning' });
      return;
    }
    setPreviewing(true);
    void previewChain(clips, blend_s)
      .then(
        (on) => (on ? toast(t('settings.previewing', { name: label })) : toast(t('settings.noLive'), { severity: 'warning' })),
        (e: unknown) => {
          const code = codeOf(e);
          if (code === 'not_implemented') {
            setNoSequence(true);
            toast(t('settings.noSequence'), { severity: 'warning' });
          } else toast(t('settings.previewFailed', { reason: code === 'unavailable' ? t('settings.noLive') : t('shared.rendererNoResponse') }), { severity: 'danger' });
        },
      )
      .finally(() => setPreviewing(false));
  };
  /** A clip alone, as a chain of one. */
  const previewClip = (clip: string) => preview(shortName(clip), [clip], []);
  /** A row's ▶: the pack's chain with the blends shown; a member that starts no chain (a proposal taken) plays alone. */
  const previewRow = (key: string) => {
    const segs = g.chains[key];
    if (!segs) return previewClip(key);
    const path = chainPath(ix, key, segs);
    const blends = path.segs.slice(1).map((s) => blendIn(s.seg.clip) ?? s.joint?.blend ?? g.crossfade_s ?? DEFAULT_CROSSFADE_S);
    preview(labelOf(key), path.segs.map((s) => s.seg.clip), blends);
  };

  const entries = pool ? entriesOf(pool) : [];
  const openRow = open && g.chains[open] && entries.some((e) => e.clip === open) ? byKey.get(open) : undefined;
  let inspector = null;
  if (openRow && pool) {
    const key = openRow.key;
    const segs = ce.editing ? proposedSegs(g, ix, key, ce.edits) : g.chains[key]!;
    const clips = segs.map((s) => s.clip);
    const path = chainPath(ce.editing ? withJoints(g, ix, clips) : ix, key, segs);
    const shipped = new Set(g.chains[key]!.map((s) => s.clip));
    // `at` past the last segment is the slot after it: only the ghosts can go there.
    const n = path.segs.length;
    const at = segPick != null && segPick > 0 && segPick <= n ? segPick : n > 1 ? 1 : n;
    const clip = at < n ? clips[at]! : null;
    const hold = clip ? holdOf(ce.edits, clip) : undefined;
    inspector = (
      <ChainDetail
        key={key}
        row={openRow}
        path={path}
        crossfade={g.crossfade_s ?? DEFAULT_CROSSFADE_S}
        blendIn={blendIn}
        adjusted={adjusted.blend_in}
        joints={ce.editing ? junctions(g, ix, key, ce.edits) : jointsOf(key)}
        note={note(key)}
        on={value(key)}
        lock={draftLock}
        previewBlock={previewBlock}
        playBlock={offline ? t('shared.processNotRunning') : noPlay ? t('settings.noPlay') : null}
        removeBlock={draftLock ?? (entries.length <= 1 ? t('settings.keepOne') : null)}
        previewing={previewing}
        onBlend={d.setBlend}
        onNote={(t) => d.setNote(key, t)}
        onToggle={(on) => d.toggle([[key, on]], savedValue)}
        onPreview={(c, b) => preview(openRow.label, c, b)}
        onPlay={() => play(openRow)}
        onRemove={() => {
          setOpen(null);
          d.setPool(pool.key, entries.filter((e) => e.clip !== key));
        }}
        edit={{
          on: ce.editing,
          onToggle: ce.toggle,
          strip: { changed: (c) => !shipped.has(c), pick: at, onPick: setSegPick, problemsOf: ce.problemsOf },
          panel: (
            <Candidates
              index={at}
              clip={clip}
              loop={clip ? !!ix.clips.get(clip)?.loop : false}
              hold={hold !== undefined ? hold : clip ? (ix.clips.get(clip)?.hold_s ?? segs[at]?.hold_range_s?.[1] ?? null) : null}
              options={clip ? candidates(g, ix, clips, at) : []}
              ghosts={ce.editing ? ghosts(g, ix, path.segs.map((s) => s.seg.clip)) : []}
              clipOf={(c) => ix.clips.get(c)}
              lock={lock ?? (ce.busy ? t('settings.busy') : null)}
              onReplace={(c) => clip && ce.add({ op: 'replace', chain: key, index: at, clip: c })}
              onInsert={(c) => clip && ce.add({ op: 'insert', chain: key, index: at, clip: c })}
              onInsertAt={(index, c) => ce.add({ op: 'insert', chain: key, index, clip: c })}
              onHold={(s) => clip && ce.add({ op: 'set', clip, hold: s })}
            />
          ),
        }}
      />
    );
  }

  const total = entries.reduce((s, e) => s + e.weight, 0);
  const detail = pool
    ? [
        ...(pool.kind === 'event' ? [groupTitle(pool.group), POSTURE[pool.posture]] : [pool.key]),
        pool.no_repeat ? t('settings.noRepeat', { count: pool.no_repeat }) : null,
        t('settings.weightSum', { total }),
      ]
        .filter(Boolean)
        .join(' │ ')
    : '';
  const sep = t('shared.listSep');
  const parts = [
    Object.keys(d.draft.pools).length > 0 ? t('settings.draftPools', { list: Object.keys(d.draft.pools).join(sep) }) : null,
    Object.keys(d.draft.blend).length > 0 ? t('settings.draftBlend', { list: Object.keys(d.draft.blend).map(shortName).join(sep) }) : null,
    Object.keys(d.draft.chains).length > 0 ? t('settings.draftSwitches', { list: Object.keys(d.draft.chains).map(labelOf).join(sep) }) : null,
    Object.keys(d.draft.notes).length > 0 ? t('settings.draftNotes', { count: Object.keys(d.draft.notes).length }) : null,
  ].filter((x) => x != null);

  return (
    <div className={styles.ms} data-motion-settings="">
      <div className={styles.mode}>
        <GameSeg
          variant="setting"
          label={t('settings.modeLabel')}
          value={m}
          options={[
            { value: 'idle', label: t('settings.modeIdle', { n: tiers.length }), disabled: tiers.length === 0 },
            { value: 'event', label: t('settings.modeEvent', { n: events.length }), disabled: events.length === 0 },
          ]}
          onChange={(v) => choose(null, v as Mode)}
        />
        <ul className={styles.legend} aria-label={t('settings.legendLabel')}>
          <li className={styles.lt}>{t('settings.legend')}</li>
          {BANDS.map((b) => (
            <li key={b} data-band={b}>
              <i aria-hidden="true" />
              {bandText(b)}
            </li>
          ))}
        </ul>
      </div>
      {mg && <Counts counts={mg.counts} />}
      {m === 'idle' ? (
        <>
          <div className={styles.sh}>
            <i className={styles.sq} aria-hidden="true" />
            <span>{t('settings.idleLoop')}</span>
            <MicroLabel>Idle Loop</MicroLabel>
            <span className={styles.orn} aria-hidden="true" />
          </div>
          <LoopMap ix={ix} lanes={tiers.map(laneOf)} sel={pool?.key ?? null} onSel={(k) => choose(k)} />
        </>
      ) : (
        <EventGrid cells={events.map(laneOf)} groupTitle={groupTitle} sel={pool?.key ?? null} onSel={(k) => choose(k)} />
      )}
      {pool ? (
        <PoolRows
          key={pool.key}
          graph={g}
          ix={ix}
          pool={pool}
          title={pool.kind === 'tier' ? `${tierName(pool.key)} ${STANDBY[pool.posture] ?? t('settings.standby.other', { stance: stanceWord(pool.posture) })}` : pool.key}
          detail={detail}
          entries={entries}
          overridden={own(pool) != null}
          adjusted={adjusted.pool[pool.key] ?? null}
          adjustedChain={adjusted.chain}
          labelOf={labelOf}
          joints={jointsOf}
          value={value}
          open={openRow ? open : null}
          onOpen={(k) => {
            setOpen(k);
            setSegPick(null);
          }}
          lock={draftLock}
          onPreview={previewRow}
          onPool={(e) => d.setPool(pool.key, e)}
          inspector={inspector}
          extra={
            groups.isError ? (
              <ErrBar message={t('settings.readGroupsFailed', { reason: GROUPS_FAIL[codeOf(groups.error) ?? ''] ?? failure(groups.error).text })} onRetry={() => void groups.refetch()} />
            ) : mg?.pools[pool.key] ? (
              <PoolProposals
                group={mg.pools[pool.key]!}
                pending={pendingOf(pool)}
                acceptBlock={draftLock ?? (entries.length >= MAX_ENTRIES ? t('shared.poolFull', { max: MAX_ENTRIES }) : null)}
                onPreview={previewClip}
                onAccept={(x) => d.setPool(pool.key, [...entries, { clip: x.clip, weight: asWeight(x.weight) }])}
                onDrop={(clip) => setDropped((s) => new Set(s).add(`${id}\n${pool.key}\n${clip}`))}
              />
            ) : null
          }
        />
      ) : (
        <p className={styles.none}>{t('settings.noPools')}</p>
      )}
      {mg && <Outside groups={mg} onPreview={previewClip} />}
      {ce.editing && (
        <ChainEditBar
          n={ce.edits.length}
          block={lock ?? (ce.hasKey ? ce.stale : t('settings.noPackageKey'))}
          busy={ce.busy}
          outcome={ce.outcome}
          general={ce.general(openRow ? proposedSegs(g, ix, openRow.key, ce.edits).map((s) => s.clip) : [])}
          onCheck={ce.check}
          onApply={ce.apply}
          onDiscard={ce.discard}
        />
      )}
      <CommitBar offline={offline} block={lock} n={d.n} parts={parts} saving={saving} onUndo={d.clear} onSave={save} />
    </div>
  );
}
