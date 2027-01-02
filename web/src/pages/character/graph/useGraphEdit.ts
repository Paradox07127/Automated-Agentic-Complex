import { useLayoutEffect, useRef, useState } from 'react';
import { getBridge, type ChainEdit, type ChainLinks, type ChainPlacement, type MotionOverrideAdjusted, type MotionOverrides } from '../../../bridge';
import i18next from '../../../i18n';
import type { Toast } from '../../../shell/feedback';
import { changedRows, settled } from '../../../shell/toast';
import { editFailure } from './chainReasons';
import type { GraphIndex } from './chainPath';
import type { MotionGraph } from './graph';
import { refusal, refusalText } from './pools';

/** Changes of one value closer than this, in ms, are one undo step: a slider's drag. */
const ONE_STEP = 1000;
const adjustedText = (a: MotionOverrideAdjusted, nameOf: (clip: string) => string) =>
  a.kind === 'pool'
    ? a.reason === 'unknown_pool'
      ? i18next.t('motions:pool.adjusted')
      : i18next.t('motions:pool.wontPlay', { reason: refusalText(a.reason) })
    : a.reason === 'game_clip'
      ? i18next.t('motions:reasons.game_clip', { x: nameOf(a.key) })
      : i18next.t('motions:shared.noClip');
const markOf = (a: MotionOverrideAdjusted) => (a.kind === 'pool' ? ('clip' in a ? `often\n${a.key}\n${a.clip}` : `pools\n${a.key}`) : `blend\n${a.key}`);
const surfaced = (g: MotionGraph, ix: GraphIndex, a: MotionOverrideAdjusted): boolean => {
  if (a.kind !== 'pool' || a.reason === 'unknown_pool') return false;
  const pool = g.pools.find((p) => p.key === a.key);
  return pool !== undefined && refusal(g, ix, pool, a.clip) === refusalText(a.reason);
};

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

/** `h` with `step`, which a move `by` put on its other side, back where it was; `from` is what was in effect after that move. What was added since stays. */
function unmoved(h: History, step: Step, by: 1 | -1, from: number): History {
  const rest = h.steps.filter((x) => x !== step);
  const at = by > 0 ? h.at - 1 : Math.min(from, h.at);
  return { steps: [...rest.slice(0, at), step, ...rest.slice(at)], at: by > 0 ? at : h.at + 1 };
}

/** The history once the values changed since `taken` were refused: the values as in `taken`, the chain edits as they are `now`. */
function withoutValues(taken: History, now: History): History {
  const inEffect = new Set(now.steps.slice(0, now.at));
  const links = now.steps.filter((x) => 'links' in x);
  const added = links.filter((x) => !taken.steps.includes(x));
  const on = [...taken.steps.filter((x, i) => ('links' in x ? inEffect.has(x) : i < taken.at)), ...added.filter((x) => inEffect.has(x))];
  // A chain edit made since leaves nothing undone before it to redo.
  const off = added.length > 0 ? links.filter((x) => !inEffect.has(x)) : taken.steps.filter((x) => !on.includes(x));
  return { steps: [...on, ...off], at: on.length };
}

/** What is sent while one package of hers is installed. Another package starts a new one, and what the old one still waits for changes nothing. */
interface Session {
  pack: string;
  /** The links the steps are of. */
  links: ChainLinks;
  /** The newest override set while one is being sent. */
  latest: MotionOverrides | null;
  /** Where a refusal of it is said. */
  mark: string | null;
  /** How often its history was emptied: a step from before is put back into none. */
  emptied: number;
}

/** `o` with one value set; null gives it back to the pack. */
export function withValue<K extends keyof MotionOverrides>(o: MotionOverrides, kind: K, key: string, value: MotionOverrides[K][string] | null): MotionOverrides {
  const { [key]: _, ...rest } = o[kind] as Record<string, unknown>;
  return { ...o, [kind]: value === null ? rest : { ...rest, [key]: value } };
}

/** `o` with the values a step changed as they were on its `side`; what was changed elsewhere since stays. */
function withSide(o: MotionOverrides, over: [MotionOverrides, MotionOverrides], side: 0 | 1): MotionOverrides {
  for (const kind of ['pools', 'blend_in'] as const)
    for (const key of Object.keys({ ...over[0][kind], ...over[1][kind] }))
      if (JSON.stringify(over[0][kind][key]) !== JSON.stringify(over[1][kind][key])) o = withValue(o, kind, key, over[side][kind][key] ?? null);
  return o;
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
  /** `over` is still the package's before `g`: none is changed until it is read. */
  stale: boolean;
  g: MotionGraph;
  ix: GraphIndex;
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
  const session = useRef<Session>({ pack: d.g.package_key, links: d.g.chain_links, latest: null, mark: null, emptied: 0 });
  const put = (s: Session, next: History) => {
    if (s !== session.current) return;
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
  const over = shown ?? d.over;
  const turn = useRef<Promise<unknown>>(Promise.resolve());
  useLayoutEffect(() => {
    const { package_key: pack, chain_links: links } = d.g;
    const was = session.current;
    if (pack !== was.pack) {
      session.current = { pack, links, latest: null, mark: null, emptied: 0 };
      setShown(null);
    }
    // Something else changed the pack or the links: the steps were made on others.
    if (pack !== was.pack || JSON.stringify(links) !== JSON.stringify(was.links)) {
      put(session.current, NO_HISTORY);
      session.current.emptied++;
    }
    session.current.links = links;
  }, [d.g]);

  const push = (s: Session, key: string | null, change: Change) => {
    const { steps, at } = hist.current;
    const top = steps[at - 1];
    const time = Date.now();
    let step: Step = { ...change, key, time };
    const same = key !== null && top?.key === key && time - top.time < ONE_STEP;
    if (same && 'over' in step && 'over' in top) step = { ...step, over: [top.over[0], step.over[1]] };
    if (same && 'links' in step && 'links' in top) step = { ...step, links: [top.links[0], step.links[1]] };
    const kept = steps.slice(0, same ? at - 1 : at);
    put(s, { steps: [...kept, step], at: kept.length + 1 });
  };

  /** Sends the newest set until none is newer: a drag sends only what the last answer did not have. A refusal is said at `mark`, the
   *  control that made it, or in the toast where null. */
  const sendOver = async (next: MotionOverrides, mark: string | null) => {
    const s = session.current;
    const sending = s.latest !== null;
    s.latest = next;
    s.mark = mark;
    setShown(next);
    if (sending) return;
    let taken = over;
    let takenAt = hist.current;
    let emptied = s.emptied;
    let skipped: MotionOverrideAdjusted[] = [];
    try {
      while (taken !== s.latest) {
        await null; // the caller records its step first
        // agentd keeps a whole set as what differs from her package: one made on another would take out what this one adds.
        if (s !== session.current) throw { code: 'stale' };
        const sent = s.latest!;
        const sentAt = hist.current;
        const sentEmptied = s.emptied;
        const rows = changedRows(`graph:${d.character}`, taken, sent);
        // Suppress clip-level pool rejections only when the row already surfaces the same reason.
        skipped = (await getBridge().avatar.motionOverrides.set(d.character, s.pack, sent)).adjusted.filter((a) => !surfaced(deps.current.g, deps.current.ix, a));
        taken = sent;
        takenAt = sentAt;
        emptied = sentEmptied;
        settled(rows);
        if (s === session.current) deps.current.onOver(taken);
      }
      if (s !== session.current) return;
      const marks: Marks = Object.fromEntries(skipped.map((a) => [markOf(a), adjustedText(a, deps.current.nameOf)]));
      setOverMarks(marks);
      if (skipped.length > 0 && JSON.stringify(marks) !== JSON.stringify(overMarks)) d.toast(i18next.t('motions:settings.skipped', { count: skipped.length }), { severity: 'warning' });
    } catch (e) {
      put(s, withoutValues(s.emptied === emptied ? takenAt : NO_HISTORY, hist.current));
      setOverMarks(refused(e, s === session.current ? s.mark : null, changedRows(`graph:${d.character}`, taken, s.latest!)));
      void deps.current.reread();
    } finally {
      s.latest = null;
      if (s === session.current) setShown(null);
    }
  };

  /** Runs `f`, which does `what` to the package it was asked on, once the chain edits before it are done; false when it failed, which it
   *  says as sendOver does. */
  const inTurn = (f: (s: Session) => Promise<void>, mark: string | null, what: string): Promise<boolean> => {
    const s = session.current;
    const about = [`graph:${d.character}:${what}`];
    setBusy(true);
    const mine = turn.current.then(() => {
      if (s !== session.current) throw { code: 'stale' };
      return f(s);
    }).then(
      () => (settled(about), setLinkMarks({}), true),
      async (e: unknown) => {
        setLinkMarks(refused(e, s === session.current ? mark : null, about));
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
  const apply = async (s: Session, edits: ChainEdit[], from?: ChainLinks): Promise<[ChainLinks, ChainLinks]> => {
    const { pack, links: before } = s;
    const after = await getBridge().avatar.motionChain.apply({ character: d.character, package_key: pack, ...(from && { links: from }), edits });
    s.links = after;
    await deps.current.reread();
    return [before, after];
  };
  const place = async (s: Session, e: ChainPlacement) => {
    const last = hist.current.steps.slice(0, hist.current.at).findLast((x) => 'links' in x && x.key === null);
    const placed = last && 'placed' in last ? last.placed : undefined;
    const again = placed && e.op === 'replace' && placed.edit.chain === e.chain && placed.edit.index === e.index;
    const edit = again ? { ...placed.edit, clip: e.clip } : e;
    const on = again ? withHolds(placed.on, s.links) : s.links;
    push(s, null, { links: await apply(s, [edit], again ? on : undefined), placed: { on, edit } });
  };

  const blocked = () => {
    if (busy) d.toast(i18next.t('motions:settings.changing'), { severity: 'warning' });
    return busy;
  };
  const move = async (by: 1 | -1) => {
    if (blocked()) return;
    const s = session.current;
    const was = hist.current;
    const step = was.steps[by > 0 ? was.at : was.at - 1]!;
    const side = by > 0 ? 1 : 0;
    const moved = { ...was, at: was.at + by };
    const { emptied } = s;
    if ('over' in step) void sendOver(withSide(over, step.over, side), null);
    // A value changed before the links are kept goes after this step.
    put(s, moved);
    if ('links' in step && !(await inTurn(async (on) => void (await apply(on, [], step.links[side])), null, `step\n${step.time}`)) && s.emptied === emptied) put(s, unmoved(hist.current, step, by, moved.at));
  };

  return {
    over,
    busy,
    marks: { ...overMarks, ...linkMarks },
    canUndo: h.at > 0,
    canRedo: h.at < h.steps.length,
    /** `mark` as sendOver's; `drag`: a value a drag changes, whose steps join. */
    change: (mark: string | null, next: MotionOverrides, drag = false) => {
      if (d.stale) return d.toast(i18next.t('motions:settings.loading'), { severity: 'warning' });
      void sendOver(next, mark);
      push(session.current, drag ? mark : null, { over: [over, next] });
    },
    /** One chain edit; an index counts in the graph shown, so only a hold waits behind another edit. */
    edit: async (e: ChainEdit, mark: string | null = editMark(e)): Promise<boolean> => {
      if (e.op !== 'set' && blocked()) return false;
      return inTurn(async (s) => {
        if (e.op !== 'set') return place(s, e);
        push(s, `hold\n${e.clip}`, { links: await apply(s, [e]) });
      }, mark, editMark(e));
    },
    restore: () => inTurn(async (s) => push(s, null, { links: await apply(s, [], {}) }), null, 'restore'),
    undo: () => void move(-1),
    redo: () => void move(1),
  };
}
