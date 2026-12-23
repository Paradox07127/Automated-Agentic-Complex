import { useEffect, useRef, useState } from 'react';
import { getBridge, type MotionPlaylist, type PlaylistState } from '../../bridge';
import type { Toast } from '../../shell/feedback';
import i18next from '../../i18n';
import { refusal } from './labels';

const EMPTY: MotionPlaylist = { items: [], loop: 'off', speed: 1 };
const IDLE: PlaylistState = { playing: false, index: null, id: null };

const said = (what: 'readFailed' | 'saveFailed' | 'stopFailed' | 'playFailed', e: unknown) => i18next.t(`mmd:setlist.${what}`, { reason: refusal(e) });
const failed = (what: 'saveFailed' | 'stopFailed' | 'playFailed', toast: Toast) => (e: unknown) => toast(said(what, e), { severity: 'danger' });

export interface Setlist {
  items: string[];
  loop: MotionPlaylist['loop'];
  speed: MotionPlaylist['speed'];
  now: Pick<PlaylistState, 'playing' | 'id'>;
  put: (items: string[]) => void;
  move: (i: number, by: -1 | 1) => void;
  setLoop: (loop: MotionPlaylist['loop']) => void;
  setSpeed: (speed: MotionPlaylist['speed']) => void;
  /** 连播 while idle, 停止 while the desktop plays it. */
  toggle: () => void;
  /** Why the list cannot change yet: it is being read, or its read failed; null once read. */
  off: string | null;
  readError: string | null;
  retry: () => void;
}

/** The MMD list of every character as far as it is hers, and the desktop's run of it, read only while she has `mmd_` actions (`ids`). */
export function useSetlist(character: string, ids: string[], toast: Toast, active: boolean): Setlist {
  const [saved, setSaved] = useState<MotionPlaylist>(EMPTY);
  // Whom `saved` was read for; edits wait for it, or a save would write over the list on disk.
  const [read, setRead] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // The list on disk as far as a save confirmed it: a failed save goes back to it.
  const onDisk = useRef<MotionPlaylist>(EMPTY);
  // One write at a time, so the shell stores them in order: `saves` ends once every edit made so far is on disk or refused, and
  // an edit replaced by a newer one (`newest`) while it waits is not sent.
  const saves = useRef(Promise.resolve());
  const newest = useRef<MotionPlaylist>(EMPTY);
  const [now, setNow] = useState<PlaylistState>(IDLE);
  const shown = ids.length > 0;

  useEffect(() => {
    if (!shown) return;
    let live = true;
    setSaved(EMPTY);
    setRead(null);
    setReadError(null);
    void saves.current
      .then(() => getBridge().character.getPlaylist(character))
      .then(
        (l) => {
          if (!live) return;
          onDisk.current = l;
          setSaved(l);
          setRead(character);
        },
        (e: unknown) => live && setReadError(said('readFailed', e)),
      );
    return () => {
      live = false;
    };
  }, [character, shown, attempt]);

  // The desktop's run is followed only while the page shows; a late reply cannot update a different list.
  const refresh = useRef<(() => void) | null>(null);
  const [playbackError, setPlaybackError] = useState<string | null>(null);
  useEffect(() => {
    if (!shown || !active) return;
    let request = 0;
    let unsubscribe: (() => void) | null = null;
    const stop = () => {
      ++request;
      unsubscribe?.();
      unsubscribe = null;
      refresh.current = null;
    };
    const read = async () => {
      const seq = ++request;
      try {
        const next = await getBridge().avatar.playlistState();
        if (seq !== request) return;
        setNow(next);
        setPlaybackError(null);
      } catch (e) {
        if (seq !== request) return;
        setPlaybackError(said('readFailed', e));
      }
    };
    const follow = () => {
      stop();
      if (document.visibilityState !== 'visible') return;
      refresh.current = read;
      void read();
      // The list's run changes only where the desktop's play does: it starts, moves to another dance or ends.
      let playing: string | null = null;
      unsubscribe = getBridge().avatar.onActionProgress((p) => {
        const id = p?.id ?? null;
        if (id === playing) return;
        playing = id;
        void read();
      });
    };
    follow();
    document.addEventListener('visibilitychange', follow);
    return () => {
      document.removeEventListener('visibilitychange', follow);
      stop();
    };
  }, [shown, active, character]);

  const items = saved.items.filter((id) => ids.includes(id));
  const save = (next: MotionPlaylist) => {
    if (read !== character) return;
    setSaved(next);
    newest.current = next;
    saves.current = saves.current.then(async () => {
      if (newest.current !== next) return;
      try {
        await getBridge().character.setPlaylist(character, next);
        onDisk.current = next;
      } catch (e) {
        failed('saveFailed', toast)(e);
        if (newest.current === next) setSaved(onDisk.current);
      }
    });
  };
  // Her new order fills her places in the list; the ids she lacks keep theirs, her added ones go last.
  const put = (next: string[]) => {
    const rest = [...next];
    const kept = saved.items.flatMap((id) => (ids.includes(id) ? rest.splice(0, 1) : [id]));
    save({ ...saved, items: [...kept, ...rest] });
  };
  return {
    items,
    loop: saved.loop,
    speed: saved.speed,
    now,
    put,
    move: (i, by) => {
      const next = [...items];
      [next[i], next[i + by]] = [next[i + by]!, next[i]!];
      put(next);
    },
    setLoop: (loop) => save({ ...saved, loop }),
    setSpeed: (speed) => save({ ...saved, speed }),
    toggle: () =>
      void (now.playing
        ? getBridge().avatar.stopPlaylist().then(() => refresh.current?.(), failed('stopFailed', toast))
        : // The desktop plays the list on disk, so it starts once the edits are there.
          (async () => {
            for (let s: Promise<void> | null = null; s !== saves.current; await s) s = saves.current;
          })()
            .then(() => getBridge().avatar.playPlaylist())
            .then((r) => {
              if (!r.ok) toast(i18next.t(r.reason === 'empty' ? 'mmd:setlist.emptyList' : 'mmd:setlist.refused'), { severity: 'danger' });
              refresh.current?.();
            }, failed('playFailed', toast))),
    off: read === character ? playbackError : i18next.t(readError ? 'mmd:setlist.unread' : 'mmd:setlist.reading'),
    readError: readError ?? playbackError,
    retry: () => {
      if (readError) setAttempt((n) => n + 1);
      if (playbackError) refresh.current?.();
    },
  };
}
