// The editor's changes with undo and redo, and 保存: the override set through avatar.motionOverrides.set, then the structure
// edits checked and, once the user agrees to the rebuild, applied through avatar.motionChain.
import { useRef, useState } from 'react';
import { getBridge, type ChainEdit, type ChainProblem, type ChainProposal, type MotionOverrideAdjusted, type MotionOverrides } from '../../../bridge';
import i18next from '../../../i18n';
import type { ConfirmSpec, Toast } from '../../../shell/feedback';
import { labelTable } from '../../../features/labelTable';
import { shellFailure } from '../labels';
import { chainFailure } from './chainReasons';
import { EMPTY_DRAFT, nextOverrides, overCount, unsaved, type GraphDraft } from './draft';
import type { ChainRow } from './graph';

type Kind = MotionOverrideAdjusted['kind'];
const HISTORY = 100;
const codeOf = (e: unknown) => (e as { code?: string } | null)?.code;
const SAVE_FAILED: Record<string, string> = labelTable(['failed', 'not_stored', 'character_changed'] as const, (id) => i18next.t(`motions:settings.saveFailed.${id}`));
const adjustedText = (a: MotionOverrideAdjusted) =>
  a.kind === 'blend_in'
    ? i18next.t('motions:shared.noClip')
    : a.reason === 'unknown_chain'
      ? i18next.t('motions:shared.noChain')
      : a.reason === 'required'
        ? i18next.t('motions:shared.required')
        : i18next.t(`motions:settings.adjusted.${a.reason}`);

interface History {
  past: GraphDraft[];
  now: GraphDraft;
  future: GraphDraft[];
}

export interface GraphEditDeps {
  character: string;
  stored: MotionOverrides | undefined;
  /** The `package_key` of the pack the graph was read from. */
  packageKey: string | undefined;
  rows: ChainRow[];
  toast: Toast;
  ask: (spec: ConfirmSpec) => void;
  /** The override set is stored. */
  onStored: (o: MotionOverrides) => void;
  /** The pack was rebuilt: read the graph again. */
  onApplied: () => void;
  /** The structure check or the rebuild found problems: show them. */
  onRefused: () => void;
}

export function useGraphEdit(d: GraphEditDeps) {
  const [h, setH] = useState<History>({ past: [], now: EMPTY_DRAFT, future: [] });
  const [pinned, setPinned] = useState<string | undefined>();
  const [busy, setBusy] = useState<'save' | 'check' | 'apply' | null>(null);
  const [adjusted, setAdjusted] = useState<Record<Kind, Record<string, string>>>({ chain: {}, pool: {}, blend_in: {} });
  const [refused, setRefused] = useState<ChainProblem[]>([]);
  const deps = useRef(d);
  deps.current = d;
  const now = h.now;

  const change = (f: (now: GraphDraft) => GraphDraft) => {
    const next = f(now);
    if (next === now) return;
    if (now.edits.length === 0 && next.edits.length > 0) setPinned(d.packageKey);
    if (next.edits !== now.edits) setRefused([]);
    setH({ past: [...h.past, now].slice(-HISTORY), now: next, future: [] });
  };

  // Said when the graph was read again from another pack since the first edit: its positions may no longer be the ones edited.
  const stale = now.edits.length > 0 && pinned !== d.packageKey ? i18next.t('motions:chainEdit.stale') : null;
  const structureBlock = !d.packageKey ? i18next.t('motions:settings.noPackageKey') : stale;
  const proposal = (edits: ChainEdit[]): ChainProposal => ({ schema: 'endfield-motion-chain-proposal/v1', character: d.character, package_key: pinned ?? '', edits });

  const refuse = (e: unknown) => {
    const f = chainFailure(e);
    setRefused(f.problems);
    d.toast(f.text, { severity: 'danger' });
    if (f.problems.length > 0) deps.current.onRefused();
  };

  const apply = (edits: ChainEdit[]) => {
    setBusy('apply');
    void getBridge()
      .avatar.motionChain.apply(proposal(edits))
      .then((r) => {
        deps.current.toast(i18next.t('motions:chainEdit.applied', { version: r.version }));
        setH((x) => ({ past: [], now: { ...x.now, edits: [] }, future: [] }));
        deps.current.onApplied();
      }, refuse)
      .finally(() => setBusy(null));
  };

  /** Checks the structure edits and asks before the rebuild; problems go to 检查. */
  const saveStructure = async (edits: ChainEdit[]) => {
    setBusy('check');
    try {
      const check = await getBridge().avatar.motionChain.check(proposal(edits));
      if (!check.ok) {
        setRefused(check.problems);
        deps.current.onRefused();
        return;
      }
    } catch (e) {
      refuse(e);
      return;
    } finally {
      setBusy(null);
    }
    deps.current.ask({
      title: i18next.t('motions:graph.rebuild.title'),
      note: [i18next.t('motions:editBar.confirmRebuild', { count: edits.length }), i18next.t('motions:editBar.confirmWait')].join('\n'),
      confirmLabel: i18next.t('motions:editBar.rebuild'),
      onConfirm: () => apply(edits),
    });
  };

  const saveOverrides = async (stored: MotionOverrides, draft: GraphDraft): Promise<boolean> => {
    const next = nextOverrides(stored, draft, d.rows);
    const landed = (skipped: MotionOverrideAdjusted[]) => {
      deps.current.onStored(next);
      setH((x) => ({ past: [], now: { ...EMPTY_DRAFT, edits: x.now.edits }, future: [] }));
      const marks: Record<Kind, Record<string, string>> = { chain: {}, pool: {}, blend_in: {} };
      for (const a of skipped) marks[a.kind][a.key] = adjustedText(a);
      setAdjusted(marks);
    };
    setBusy('save');
    try {
      const reply = await getBridge().avatar.motionOverrides.set(d.character, next);
      landed(reply.adjusted);
      const n = reply.adjusted.length;
      d.toast(n > 0 ? i18next.t('motions:settings.savedSkipped', { count: n }) : i18next.t('common:status.saved'), n > 0 ? { severity: 'warning' } : undefined);
      return true;
    } catch (e) {
      if (codeOf(e) !== 'stored_not_applied') {
        d.toast(i18next.t('motions:settings.saveFailedToast', { reason: SAVE_FAILED[codeOf(e) ?? ''] ?? shellFailure(e) }), { severity: 'danger' });
        return false;
      }
      landed([]);
      d.toast(i18next.t('motions:settings.storedNotApplied'), { severity: 'warning' });
      return true;
    } finally {
      setBusy(null);
    }
  };

  return {
    now,
    n: unsaved(now),
    busy,
    adjusted,
    refused,
    structureBlock,
    canUndo: h.past.length > 0,
    canRedo: h.future.length > 0,
    change,
    undo: () => h.past.length > 0 && setH({ past: h.past.slice(0, -1), now: h.past[h.past.length - 1]!, future: [now, ...h.future] }),
    redo: () => h.future.length > 0 && setH({ past: [...h.past, now], now: h.future[0]!, future: h.future.slice(1) }),
    save: async () => {
      if (!d.stored) return;
      const edits = now.edits;
      if (overCount(now) > 0 && !(await saveOverrides(d.stored, now))) return;
      if (edits.length === 0) return;
      if (structureBlock) {
        d.toast(structureBlock, { severity: 'warning' });
        return;
      }
      await saveStructure(edits);
    },
  };
}
