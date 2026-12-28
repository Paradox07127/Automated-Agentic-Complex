import { useEffect, useRef, useState } from 'react';
import type { PlayControl } from '../../../../protocol/ui-bridge/motion.mts';
import { getBridge, type MmdEntry } from '../../bridge';
import { shellReason } from '../../domain/errorText';
import { motionImportReason } from '../../features/character/labels';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';

/** After the last change, so that a run of them saves once. */
const SAVE_MS = 400;

/** The seconds a dance's music comes before it, those of the vocal over it with its volume, and those the lyrics come before the music with whether they
 *  show; null for what the dance has not. */
interface Placed { bgm: { offsetS: number } | null; vocal: { offsetS: number; volume: number } | null; lyrics: { offsetS: number; shown: boolean } | null }

export interface DanceSound {
  /** Null without a dance. */
  value: Placed | null;
  set: (to: Placed) => void;
  /** Ends once every change so far is saved: a play begun after it has the music where it was heard. */
  saved: () => Promise<unknown>;
}

const placedOf = (entry: MmdEntry | undefined): Placed | null =>
  entry ? { bgm: entry.bgm && { offsetS: entry.bgm.offsetS ?? 0 }, vocal: entry.vocal && { offsetS: entry.vocal.offsetS ?? 0, volume: entry.vocal.volume },
    lyrics: entry.lyrics && { offsetS: entry.lyrics.offsetS ?? 0, shown: entry.lyrics.shown } } : null;

/** Where the music, the vocal and the lyrics of `entry` are. What plays has them mixed: music alone moves at once in it (`shift`), beside a vocal it is mixed
 *  again and `onSaved` told to `replay`. */
export function useSound(entry: MmdEntry | undefined, shift: (c: PlayControl) => void, onSaved: (replay: boolean) => Promise<unknown>): DanceSound {
  const id = entry?.id;
  const [own, setOwn] = useState<{ id: string; at: Placed } | null>(null);
  const pending = useRef<{ id: string; at: Placed; mixed: boolean; timer: ReturnType<typeof setTimeout> } | null>(null);
  const saves = useRef<Promise<unknown>>(Promise.resolve());
  const shown = useRef(id);
  shown.current = id;
  const save = () => {
    const p = pending.current;
    if (p === null) return saves.current;
    pending.current = null;
    clearTimeout(p.timer);
    const { bgm, vocal, lyrics } = p.at;
    const failed = (reason: string) => toast(i18next.t('mmd:inspector.offsetFailed', { reason }), { severity: 'danger' });
    const mine: Promise<unknown> = (saves.current = saves.current
      .then(() => getBridge().mmd.setMedia(p.id, { ...(bgm && { bgm }), ...(vocal && { vocal }), ...(lyrics && { lyrics }) }))
      .then((r) => r.ok || failed(motionImportReason(r.reason, r.detail)), (e: unknown) => failed(shellReason(e)))
      .then(() => onSaved(p.mixed && shown.current === p.id))
      .then(() => pending.current === null && saves.current === mine && setOwn(null)));
    return mine;
  };
  // Another dance, or leaving the page.
  useEffect(() => () => void save(), [id]);
  const value = own !== null && own.id === id ? own.at : placedOf(entry);
  return {
    value,
    set: (at) => {
      if (id === undefined || value === null) return;
      const heard = at.bgm !== value.bgm || at.vocal !== value.vocal;
      if (heard && at.bgm && value.bgm && at.vocal === null) shift({ op: 'shift', by: at.bgm.offsetS - value.bgm.offsetS });
      setOwn({ id, at });
      if (pending.current) clearTimeout(pending.current.timer);
      pending.current = { id, at, mixed: (heard && at.vocal !== null) || pending.current?.mixed === true, timer: setTimeout(save, SAVE_MS) };
    },
    saved: save,
  };
}
