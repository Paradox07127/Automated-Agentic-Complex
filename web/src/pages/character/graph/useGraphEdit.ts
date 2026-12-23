import { useEffect, useRef, useState } from 'react';
import { CHAIN_SCHEMA } from '../../../../../protocol/ui-bridge/motion.mts';
import { getBridge, type ChainEdit, type ChainPlacement, type ChainProposal, type ChainSet, type MotionOverrideAdjusted, type MotionOverrides } from '../../../bridge';
import { bridgeFailure, shellReason } from '../../../domain/errorText';
import i18next from '../../../i18n';
import type { Toast } from '../../../shell/feedback';
import { labelTable } from '../../../features/labelTable';
import { chainFailure } from './chainReasons';
import type { MotionGraph } from './graph';

type Kind = MotionOverrideAdjusted['kind'];
/** Changes of one value closer than this, in ms, are one undo step: a slider's drag. */
const ONE_STEP = 1000;
const SAVE_FAILED: Record<string, string> = labelTable(['failed', 'not_stored', 'character_changed'] as const, (id) => i18next.t(`motions:settings.saveFailed.${id}`));
const adjustedText = (a: MotionOverrideAdjusted) =>
  a.kind === 'blend_in'
    ? i18next.t('motions:shared.noClip')
    : a.reason === 'unknown_chain'
      ? i18next.t('motions:shared.noChain')
      : a.reason === 'required'
        ? i18next.t('motions:shared.required')
        : i18next.t(`motions:settings.adjusted.${a.reason}`);

/** What was before and after: the whole override set, or her pack's chain edits. `placed`: the clip a step put in, and the chain
 *  edits it was put in on, where another clip chosen for its place goes. */
type Change = { over: [MotionOverrides, MotionOverrides] } | { links: [ChainSet[], ChainSet[]]; placed?: { on: ChainSet[]; edit: ChainPlacement } };
/** `key`: the value a drag changes; steps without one never join. */
type Step = Change & { key: string | null; time: number };
interface History {
  steps: Step[];
  /** How many of the steps are in effect. */
  at: number;
}
const NO_HISTORY: History = { steps: [], at: 0 };

/** `o` with one value set; null gives it back to the pack. */
export function withValue<K extends keyof MotionOverrides>(o: MotionOverrides, kind: K, key: string, value: MotionOverrides[K][string] | null): MotionOverrides {
  const { [key]: _, ...rest } = o[kind] as Record<string, unknown>;
  return { ...o, [kind]: value === null ? rest : { ...rest, [key]: value } };
}

interface GraphEditDeps {
  character: string;
  over: MotionOverrides;
  g: MotionGraph;
  toast: Toast;
  onOver: (o: MotionOverrides) => void;
  /** Reads the graph again; undefined when it could not be read. */
  reread: () => Promise<MotionGraph | null | undefined>;
}

/** Saves each change as it is made. */
export function useGraphEdit(d: GraphEditDeps) {
  const [h, setH] = useState(NO_HISTORY);
  const [shown, setShown] = useState<MotionOverrides | null>(null);
  const [busy, setBusy] = useState(false);
  const [adjusted, setAdjusted] = useState<Record<Kind, Record<string, string>>>({ chain: {}, pool: {}, blend_in: {} });
  const deps = useRef(d);
  deps.current = d;
  const hist = useRef(h);
  const put = (next: History) => {
    hist.current = next;
    setH(next);
  };
  /** The newest override set while one is being saved. */
  const latest = useRef<MotionOverrides | null>(null);
  const over = shown ?? d.over;

  const pack = useRef(d.g.package_key);
  const own = useRef(new Set([pack.current]));
  const turn = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => {
    if (busy || own.current.has(d.g.package_key)) return;
    // Something else rewrote the pack: the steps were made on another one.
    pack.current = d.g.package_key;
    own.current = new Set([pack.current]);
    put(NO_HISTORY);
  }, [busy, d.g.package_key]);

  const push = (key: string | null, change: Change) => {
    const { steps, at } = hist.current;
    const top = steps[at - 1];
    const time = Date.now();
    let step: Step = { ...change, key, time };
    const same = key !== null && top?.key === key && time - top.time < ONE_STEP;
    if (same && 'over' in step && 'over' in top) step = { ...step, over: [top.over[0], step.over[1]] };
    if (same && 'links' in step && 'links' in top) step = { ...step, links: [top.links[0], step.links[1]] };
    const kept = steps.slice(0, same ? at - 1 : at);
    put({ steps: [...kept, step], at: kept.length + 1 });
  };

  /** Saves the newest set until none is newer: a drag sends only what the last save did not. */
  const saveOver = async (next: MotionOverrides) => {
    const saving = latest.current !== null;
    latest.current = next;
    setShown(next);
    if (saving) return;
    let saved = over;
    let savedAt = hist.current;
    let skipped: MotionOverrideAdjusted[] = [];
    let late = false;
    try {
      while (saved !== latest.current) {
        await null; // the caller records its step first
        const sent = latest.current;
        const sentAt = hist.current;
        late = false;
        try {
          skipped = (await getBridge().avatar.motionOverrides.set(d.character, sent)).adjusted;
        } catch (e) {
          if (bridgeFailure(e).code !== 'stored_not_applied') throw e;
          late = true;
        }
        saved = sent;
        savedAt = sentAt;
        deps.current.onOver(saved);
      }
      const marks: Record<Kind, Record<string, string>> = { chain: {}, pool: {}, blend_in: {} };
      for (const a of skipped) marks[a.kind][a.key] = adjustedText(a);
      setAdjusted(marks);
      if (late) d.toast(i18next.t('motions:settings.storedNotApplied'), { severity: 'warning' });
      else if (skipped.length > 0 && JSON.stringify(marks) !== JSON.stringify(adjusted)) d.toast(i18next.t('motions:settings.savedSkipped', { count: skipped.length }), { severity: 'warning' });
    } catch (e) {
      put(savedAt);
      d.toast(i18next.t('motions:settings.saveFailedToast', { reason: SAVE_FAILED[bridgeFailure(e).code ?? ''] ?? shellReason(e) }), { severity: 'danger' });
    } finally {
      latest.current = null;
      setShown(null);
    }
  };

  /** Runs `f` once the chain saves before it are done; false when it failed, which it says. */
  const inTurn = (f: () => Promise<void>): Promise<boolean> => {
    setBusy(true);
    const mine = turn.current.then(f).then(
      () => true,
      async (e: unknown) => {
        deps.current.toast(i18next.t('motions:graph.refused', { reason: chainFailure(e) }), { severity: 'danger' });
        await deps.current.reread();
        return false;
      },
    );
    turn.current = mine;
    return mine.finally(() => {
      if (turn.current === mine) setBusy(false);
    });
  };
  /** Saves one proposal, which is taken whole or not at all. */
  const apply = async (edits: ChainProposal['edits']) => {
    const saved = await getBridge().avatar.motionChain.apply({ schema: CHAIN_SCHEMA, character: d.character, package_key: pack.current, edits });
    const g = await deps.current.reread();
    if (g) {
      pack.current = g.package_key;
      own.current.add(g.package_key);
    }
    return saved;
  };
  const place = async (e: ChainPlacement) => {
    const made = hist.current.steps.slice(0, hist.current.at).filter((s) => 'links' in s);
    const last = made.findLast((s) => s.key === null)?.placed;
    const again = e.op === 'replace' && last?.edit.chain === e.chain && last.edit.index === e.index;
    const edit = again ? { ...last.edit, clip: e.clip } : e;
    // Holds set since stay.
    const base = again && [...last.on.filter((x) => x.hold === undefined), ...made.at(-1)!.links[1].filter((x) => x.hold !== undefined)];
    const { before, after } = await apply(base ? [{ op: 'restore' }, ...base, edit] : [edit]);
    push(null, { links: [before, after], placed: { on: base || before, edit } });
  };

  const blocked = () => {
    if (busy) d.toast(i18next.t('motions:settings.saving'), { severity: 'warning' });
    return busy;
  };
  const move = async (by: 1 | -1) => {
    if (blocked()) return;
    const { steps, at } = hist.current;
    const step = steps[by > 0 ? at : at - 1]!;
    const side = by > 0 ? 1 : 0;
    if ('over' in step) void saveOver(step.over[side]);
    else if (!(await inTurn(async () => void (await apply([{ op: 'restore' }, ...step.links[side]]))))) return;
    put({ steps, at: at + by });
  };

  return {
    over,
    busy,
    adjusted,
    canUndo: h.at > 0,
    canRedo: h.at < h.steps.length,
    /** `key`: the value changed, for one a drag changes. */
    change: (key: string | null, next: MotionOverrides) => {
      void saveOver(next);
      push(key, { over: [over, next] });
    },
    /** One chain edit; an index counts in the graph shown, so only a hold waits behind another edit. */
    edit: async (e: ChainEdit): Promise<boolean> => {
      if (e.op !== 'set' && blocked()) return false;
      return inTurn(async () => {
        if (e.op !== 'set') return place(e);
        const { before, after } = await apply([e]);
        push(`hold\n${e.clip}`, { links: [before, after] });
      });
    },
    restore: () =>
      inTurn(async () => {
        const { before, after } = await apply([{ op: 'restore' }]);
        push(null, { links: [before, after] });
      }),
    undo: () => void move(-1),
    redo: () => void move(1),
  };
}
