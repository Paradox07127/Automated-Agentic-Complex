import { useEffect, useRef, useState } from 'react';
import { getBridge, type ChainEdit, type ChainLinks, type ChainPlacement, type MotionOverrideAdjusted, type MotionOverrides } from '../../../bridge';
import i18next from '../../../i18n';
import type { Toast } from '../../../shell/feedback';
import { changedRows, settled } from '../../../shell/toast';
import { editFailure } from './chainReasons';
import type { MotionGraph } from './graph';

/** Changes of one value closer than this, in ms, are one undo step: a slider's drag. */
const ONE_STEP = 1000;
const adjustedText = (a: MotionOverrideAdjusted, nameOf: (clip: string) => string) =>
  a.kind === 'pool'
    ? i18next.t('motions:pool.adjusted')
    : a.reason === 'game_clip'
      ? i18next.t('motions:reasons.game_clip', { x: nameOf(a.key) })
      : i18next.t('motions:shared.noClip');

/** What did not come of a change, under the control that made it: `often\n<pool>\n<clip>`, `pools\n<pool>`, `blend\n<clip>`,
 *  `remove\n<chain>`, `switch\n<action>` or an editMark. */
export type Marks = Record<string, string>;
export const editMark = (e: ChainEdit) => (e.op === 'set' ? `hold\n${e.clip}` : `${e.op}\n${e.chain}\n${e.index}\n${e.clip}`);

/** What was before and after: the whole override set, or her links. `placed`: the clip a step put in, and the links it was put in
 *  on, where another clip chosen for its place goes. */
type Change = { over: [MotionOverrides, MotionOverrides] } | { links: [ChainLinks, ChainLinks]; placed?: { on: ChainLinks; edit: ChainPlacement } };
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

/** The links of `on` with the holds of `now`. */
function withHolds(on: ChainLinks, now: ChainLinks): ChainLinks {
  const links: ChainLinks = Object.fromEntries(Object.entries(on).map(([clip, { hold_seconds: _, ...leads }]) => [clip, leads]));
  for (const [clip, { hold_seconds }] of Object.entries(now)) if (hold_seconds !== undefined) links[clip] = { ...links[clip], hold_seconds };
  return links;
}

interface GraphEditDeps {
  character: string;
  over: MotionOverrides;
  g: MotionGraph;
  nameOf: (clip: string) => string;
  toast: Toast;
  onOver: (o: MotionOverrides) => void;
  /** Reads the graph again. */
  reread: () => Promise<unknown>;
}

/** Keeps each change as it is made. */
export function useGraphEdit(d: GraphEditDeps) {
  const [h, setH] = useState(NO_HISTORY);
  const [shown, setShown] = useState<MotionOverrides | null>(null);
  const [busy, setBusy] = useState(false);
  const [overMarks, setOverMarks] = useState<Marks>({});
  const [linkMarks, setLinkMarks] = useState<Marks>({});
  const deps = useRef(d);
  deps.current = d;
  const hist = useRef(h);
  const put = (next: History) => {
    hist.current = next;
    setH(next);
  };
  /** The marks that say a change was refused: at `mark`, or none and the toast, which stays until `about` is saved. */
  const refused = (e: unknown, mark: string | null, about: string[]): Marks => {
    const text = i18next.t('motions:graph.refused', { reason: editFailure(e, deps.current.nameOf) });
    if (mark !== null) return { [mark]: text };
    deps.current.toast(text, { severity: 'danger', about });
    return {};
  };
  /** The newest override set while one is being sent. */
  const latest = useRef<MotionOverrides | null>(null);
  /** Where a refusal of it is said. */
  const markOf = useRef<string | null>(null);
  const over = shown ?? d.over;

  /** The pack and the links the steps are of. */
  const of = useRef({ pack: d.g.package_key, links: d.g.chain_links });
  const turn = useRef<Promise<unknown>>(Promise.resolve());
  useEffect(() => {
    const { package_key: pack, chain_links: links } = d.g;
    // Something else changed the pack or the links: the steps were made on others.
    if (pack !== of.current.pack || JSON.stringify(links) !== JSON.stringify(of.current.links)) put(NO_HISTORY);
    of.current = { pack, links };
  }, [d.g]);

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

  /** Sends the newest set until none is newer: a drag sends only what the last answer did not have. A refusal is said at `mark`, the
   *  control that made it, or in the toast where null. */
  const sendOver = async (next: MotionOverrides, mark: string | null) => {
    const sending = latest.current !== null;
    latest.current = next;
    markOf.current = mark;
    setShown(next);
    if (sending) return;
    let taken = over;
    let takenAt = hist.current;
    let skipped: MotionOverrideAdjusted[] = [];
    try {
      while (taken !== latest.current) {
        await null; // the caller records its step first
        const sent = latest.current;
        const sentAt = hist.current;
        const rows = changedRows(`graph:${d.character}`, taken, sent);
        // A chain its pool never plays says so in its own row (GraphInspector).
        skipped = (await getBridge().avatar.motionOverrides.set(d.character, sent)).adjusted.filter((a) => a.kind !== 'pool' || a.reason === 'unknown_pool');
        taken = sent;
        takenAt = sentAt;
        settled(rows);
        deps.current.onOver(taken);
      }
      const marks: Marks = Object.fromEntries(skipped.map((a) => [`${a.kind === 'pool' ? 'pools' : 'blend'}\n${a.key}`, adjustedText(a, deps.current.nameOf)]));
      setOverMarks(marks);
      if (skipped.length > 0 && JSON.stringify(marks) !== JSON.stringify(overMarks)) d.toast(i18next.t('motions:settings.skipped', { count: skipped.length }), { severity: 'warning' });
    } catch (e) {
      put(takenAt);
      setOverMarks(refused(e, markOf.current, changedRows(`graph:${d.character}`, taken, latest.current)));
    } finally {
      latest.current = null;
      setShown(null);
    }
  };

  /** Runs `f`, which does `what`, once the chain edits before it are done; false when it failed, which it says as sendOver does. */
  const inTurn = (f: () => Promise<void>, mark: string | null, what: string): Promise<boolean> => {
    const about = [`graph:${d.character}:${what}`];
    setBusy(true);
    const mine = turn.current.then(f).then(
      () => (settled(about), setLinkMarks({}), true),
      async (e: unknown) => {
        setLinkMarks(refused(e, mark, about));
        await deps.current.reread();
        return false;
      },
    );
    turn.current = mine;
    return mine.finally(() => {
      if (turn.current === mine) setBusy(false);
    });
  };
  /** The links before and after `edits`, made on `from`, else on the ones kept now; taken whole or not at all. */
  const apply = async (edits: ChainEdit[], from?: ChainLinks): Promise<[ChainLinks, ChainLinks]> => {
    const { pack, links: before } = of.current;
    const after = await getBridge().avatar.motionChain.apply({ character: d.character, package_key: pack, ...(from && { links: from }), edits });
    of.current = { pack, links: after };
    await deps.current.reread();
    return [before, after];
  };
  const place = async (e: ChainPlacement) => {
    const last = hist.current.steps.slice(0, hist.current.at).findLast((s) => 'links' in s && s.key === null);
    const placed = last && 'placed' in last ? last.placed : undefined;
    const again = placed && e.op === 'replace' && placed.edit.chain === e.chain && placed.edit.index === e.index;
    const edit = again ? { ...placed.edit, clip: e.clip } : e;
    const on = again ? withHolds(placed.on, of.current.links) : of.current.links;
    push(null, { links: await apply([edit], again ? on : undefined), placed: { on, edit } });
  };

  const blocked = () => {
    if (busy) d.toast(i18next.t('motions:settings.changing'), { severity: 'warning' });
    return busy;
  };
  const move = async (by: 1 | -1) => {
    if (blocked()) return;
    const { steps, at } = hist.current;
    const step = steps[by > 0 ? at : at - 1]!;
    const side = by > 0 ? 1 : 0;
    if ('over' in step) void sendOver(step.over[side], null);
    else if (!(await inTurn(async () => void (await apply([], step.links[side])), null, `step\n${step.time}`))) return;
    put({ steps, at: at + by });
  };

  return {
    over,
    busy,
    marks: { ...overMarks, ...linkMarks },
    canUndo: h.at > 0,
    canRedo: h.at < h.steps.length,
    /** `mark` as sendOver's; `drag`: a value a drag changes, whose steps join. */
    change: (mark: string | null, next: MotionOverrides, drag = false) => {
      void sendOver(next, mark);
      push(drag ? mark : null, { over: [over, next] });
    },
    /** One chain edit; an index counts in the graph shown, so only a hold waits behind another edit. */
    edit: async (e: ChainEdit, mark: string | null = editMark(e)): Promise<boolean> => {
      if (e.op !== 'set' && blocked()) return false;
      return inTurn(async () => {
        if (e.op !== 'set') return place(e);
        push(`hold\n${e.clip}`, { links: await apply([e]) });
      }, mark, editMark(e));
    },
    restore: () => inTurn(async () => push(null, { links: await apply([], {}) }), null, 'restore'),
    undo: () => void move(-1),
    redo: () => void move(1),
  };
}
