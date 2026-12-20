import { useEffect, useRef, useState } from 'react';
import { getBridge, type MotionPlaylist, type PlaylistState } from '../../bridge';
import type { Toast } from '../../shell/feedback';
import { hostReason } from '../../features/character/labels';
import i18next from '../../i18n';

const EMPTY: MotionPlaylist = { items: [], loop: 'off', speed: 1 };
const IDLE: PlaylistState = { playing: false, index: null, id: null };

const said = (what: 'readFailed' | 'saveFailed' | 'stopFailed' | 'playFailed', e: unknown) => {
  const code = (e as { code?: string } | null)?.code;
  const reason =
    code === 'not_implemented' ? i18next.t('features:character.notSupported') : code === 'character_changed' ? hostReason(code) : i18next.t('features:character.rendererNoResponse');
  return i18next.t(`mmd:setlist.${what}`, { reason });
};
const failed = (what: 'saveFailed' | 'stopFailed' | 'playFailed', toast: Toast) => (e: unknown) => toast(said(what, e), { severity: 'danger' });

export interface Setlist {
  /** Her dances of the list, in its order. */
  items: string[];
  loop: MotionPlaylist['loop'];
  speed: MotionPlaylist['speed'];
  /** `index` counts in `items`. */
  now: PlaylistState;
  put: (items: string[]) => void;
  move: (i: number, by: -1 | 1) => void;
  setLoop: (loop: MotionPlaylist['loop']) => void;
  setSpeed: (speed: MotionPlaylist['speed']) => void;
  /** 连播 while idle, 停止 while the desktop plays it. */
  toggle: () => void;
  /** Why the list cannot change yet: it is being read, or its read failed; null once read. */
  off: string | null;
  /** The failed read's sentence; null otherwise. */
  readError: string | null;
  retry: () => void;
}

/** The MMD list of every character (`character.getPlaylist/setPlaylist`) as far as it is hers, and the desktop's run of it
 *  (`avatar.playPlaylist/stopPlaylist/playlistState`), read only while she has `mmd_` actions (`ids`). */
export function useSetlist(character: string, ids: string[], toast: Toast, active: boolean): Setlist {
  const [saved, setSaved] = useState<MotionPlaylist>(EMPTY);
  // Whom `saved` was read for; edits wait for it, or a save would write over the list on disk.
  const [read, setRead] = useState<string | null>(null);
  const [readError, setReadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  // Only the latest save rolls back on failure.
  const last = useRef(0);
  const [now, setNow] = useState<PlaylistState>(IDLE);
  const shown = ids.length > 0;

  useEffect(() => {
    if (!shown) return;
    let live = true;
    last.current++;
    setSaved(EMPTY);
    setRead(null);
    setReadError(null);
    getBridge()
      .character.getPlaylist(character)
      .then(
        (l) => {
          if (!live) return;
          setSaved(l);
          setRead(character);
        },
        (e: unknown) => {
          if (!live) return;
          setReadError(said('readFailed', e));
        },
      );
    return () => {
      live = false;
    };
  }, [character, shown, attempt]);

  // Keep desktop playback independent of page visibility. A late reply cannot update a different list.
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
    const before = saved;
    const n = ++last.current;
    setSaved(next);
    getBridge()
      .character.setPlaylist(character, next)
      .catch((e: unknown) => {
        if (n === last.current) setSaved(before);
        failed('saveFailed', toast)(e);
      });
  };
  // Her new order fills her places in the list; the ids she lacks keep theirs, her added ones go last.
  const put = (next: string[]) => {
    const rest = [...next];
    const kept = saved.items.flatMap((id) => (!ids.includes(id) ? [id] : rest.length > 0 ? [rest.shift()!] : []));
    save({ ...saved, items: [...kept, ...rest] });
  };
  const at = now.id === null ? -1 : items.indexOf(now.id);
  return {
    items,
    loop: saved.loop,
    speed: saved.speed,
    now: { ...now, index: now.playing && at >= 0 ? at : null },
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
        : getBridge()
            .avatar.playPlaylist()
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
