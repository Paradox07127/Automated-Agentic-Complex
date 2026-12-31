import { useEffect, useRef, useState } from 'react';
import type { DanceMark, DanceTrim, PlayControl } from '../../../../protocol/ui-bridge/motion.mts';
import { getBridge, type MmdEntry } from '../../bridge';
import { shellReason } from '../../domain/errorText';
import { motionImportReason } from '../../features/character/labels';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';

/** After the last change, so that a run of them saves once. */
const SAVE_MS = 400;

/** The seconds a dance's music comes before it, those of the vocal over it with its volume, and those the lyrics come before the music with whether they
 *  show; null for what the dance has not. `trim`, `faceWeight` and `marks` are `MmdEntry`'s. */
export interface Placed { bgm: { offsetS: number } | null; vocal: { offsetS: number; volume: number } | null; lyrics: { offsetS: number; shown: boolean } | null;
  trim: DanceTrim | null; faceWeight: number; marks: DanceMark[] }

export interface DanceSound {
  of: (entry: MmdEntry) => Placed;
  set: (entry: MmdEntry, to: Placed) => void;
  /** Ends once every change so far is saved: a play begun after it has the music where it was heard. */
  saved: () => Promise<unknown>;
}

const placedOf = (entry: MmdEntry): Placed => ({
  bgm: entry.bgm && { offsetS: entry.bgm.offsetS ?? 0 }, vocal: entry.vocal && { offsetS: entry.vocal.offsetS ?? 0, volume: entry.vocal.volume },
  lyrics: entry.lyrics && { offsetS: entry.lyrics.offsetS ?? 0, shown: entry.lyrics.shown },
  trim: entry.trim, faceWeight: entry.faceWeight, marks: entry.marks,
});
const TRACKS = ['bgm', 'vocal', 'lyrics'] as const;
const DANCED = ['trim', 'faceWeight', 'marks'] as const;
/** Only what the user changed: another window may have changed the rest. */
type Change = { [K in (typeof TRACKS)[number]]?: Partial<NonNullable<Placed[K]>> } & Partial<Pick<Placed, (typeof DANCED)[number]>>;

const changeOf = (was: Placed, to: Placed): Change => Object.fromEntries([
  ...TRACKS.flatMap((k) => {
    const old = was[k] as Record<string, unknown> | null, fields = Object.entries(to[k] ?? {}).filter(([f, v]) => v !== old?.[f]);
    return fields.length > 0 ? [[k, Object.fromEntries(fields)]] : [];
  }),
  ...DANCED.flatMap((k) => (to[k] === was[k] ? [] : [[k, to[k]]])),
]);
const joined = (a: Change, b: Change): Change =>
  ({ ...a, ...b, ...Object.fromEntries(TRACKS.flatMap((k) => (a[k] || b[k] ? [[k, { ...a[k], ...b[k] }]] : []))) });
const changed = (at: Placed, by: Change): Placed =>
  ({ ...at, ...by, bgm: at.bgm && { ...at.bgm, ...by.bgm }, vocal: at.vocal && { ...at.vocal, ...by.vocal }, lyrics: at.lyrics && { ...at.lyrics, ...by.lyrics } });

/** Where the music, the vocal and the lyrics of each dance are. The one that plays, `id`, has them mixed: music alone moves at once in it (`shift`), beside a
 *  vocal it is mixed again and `onSaved` told to `replay`, as for another part of the dance, `part`, or more or less of its face; a save that failed replays nothing. */
export function useSound(id: string | undefined, shift: (c: PlayControl) => void, onSaved: (replay: boolean, part: DanceTrim | null | undefined) => Promise<unknown>): DanceSound {
  /** What the user gave each dance, until the library has it. */
  const [own, setOwn] = useState<Record<string, Change>>({});
  const pending = useRef<{ id: string; own: Change; change: Change; anew: boolean; timer: ReturnType<typeof setTimeout> } | null>(null);
  const saves = useRef<Promise<unknown>>(Promise.resolve());
  const shown = useRef(id);
  shown.current = id;
  const save = () => {
    const p = pending.current;
    if (p === null) return saves.current;
    pending.current = null;
    clearTimeout(p.timer);
    const failed = (reason: string) => {
      toast(i18next.t('mmd:inspector.offsetFailed', { reason }), { severity: 'danger' });
      return false;
    };
    saves.current = saves.current
      .then(() => getBridge().mmd.setMedia(p.id, p.change))
      .then((r) => r.ok || failed(motionImportReason(r.reason, r.detail)), (e: unknown) => failed(shellReason(e)))
      .then((ok) => onSaved(ok && p.anew && shown.current === p.id, p.change.trim))
      .then(() => setOwn(({ [p.id]: at, ...rest }) => (at === undefined || at === p.own ? rest : { ...rest, [p.id]: at })));
    return saves.current;
  };
  // Another dance, or leaving the page.
  useEffect(() => () => void save(), [id]);
  const of = (entry: MmdEntry) => changed(placedOf(entry), own[entry.id] ?? {});
  return {
    of,
    set: (entry, at) => {
      const value = of(entry), heard = at.bgm?.offsetS !== value.bgm?.offsetS || at.vocal?.offsetS !== value.vocal?.offsetS || at.vocal?.volume !== value.vocal?.volume;
      if (pending.current && pending.current.id !== entry.id) void save();
      if (heard && entry.id === id && at.bgm && value.bgm && at.vocal === null) shift({ op: 'shift', by: at.bgm.offsetS - value.bgm.offsetS });
      const change = changeOf(value, at), mine = joined(own[entry.id] ?? {}, change);
      setOwn((all) => ({ ...all, [entry.id]: mine }));
      if (pending.current) clearTimeout(pending.current.timer);
      const anew = (heard && at.vocal !== null) || at.trim !== value.trim || at.faceWeight !== value.faceWeight || pending.current?.anew === true;
      pending.current = { id: entry.id, own: mine, change: joined(pending.current?.change ?? {}, change), anew, timer: setTimeout(save, SAVE_MS) };
    },
    saved: save,
  };
}
