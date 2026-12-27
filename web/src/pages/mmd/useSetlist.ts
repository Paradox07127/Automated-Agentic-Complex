import { useEffect, useMemo, useRef, useState } from 'react';
import { getBridge, type MotionPlaylist, type PlaylistState } from '../../bridge';
import { ONCE, type PlayModes } from '../../features/character/PlayBar';
import { offReason } from '../../shell/switches';
import { toast } from '../../shell/toast';
import i18next from '../../i18n';
import { bridgeFailure, shellReason } from '../../domain/errorText';
import type { RegionSource } from '../../ui';

const EMPTY: MotionPlaylist = { items: [], ...ONCE };
const IDLE: PlaylistState = { playing: false, index: null, id: null, resume: null };

const failed = (what: 'saveFailed' | 'stopFailed' | 'playFailed') => (e: unknown) => {
  if (bridgeFailure(e).code === 'plugin_off') return toast(offReason('dance'), { severity: 'warning' });
  toast(i18next.t(`mmd:setlist.${what}`, { reason: shellReason(e) }), { severity: 'danger' });
};

export interface Setlist {
  items: string[];
  modes: PlayModes;
  now: Pick<PlaylistState, 'playing' | 'id'>;
  put: (items: string[]) => void;
  move: (i: number, by: -1 | 1) => void;
  setModes: (m: PlayModes) => void;
  /** 连播 while idle, 停止 while the desktop plays it. */
  toggle: () => void;
  /** The place, from 1, of the dance the last show stopped at; null with nothing to go on with. */
  resume: number | null;
  goOn: () => void;
  /** Why the list cannot change yet: it is being read, or its read failed; null once read. */
  off: string | null;
  /** The read of the list, or of the desktop's run of it. */
  source: RegionSource<unknown>;
}

/** The MMD list of every character as far as it is hers, and the desktop's run of it, read only while she has `mmd_` actions (`ids`). A play waits for `ready`. */
export function useSetlist(character: string, ids: ReadonlySet<string>, active: boolean, ready: () => Promise<unknown>): Setlist {
  const [saved, setSaved] = useState<MotionPlaylist>(EMPTY);
  // Whom `saved` was read for; edits wait for it, or a save would write over the list on disk.
  const [read, setRead] = useState<string | null>(null);
  const [readError, setReadError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  // The list on disk as far as a save confirmed it: a failed save goes back to it.
  const onDisk = useRef<MotionPlaylist>(EMPTY);
  // One write at a time, so the shell stores them in order: `saves` ends once every edit made so far is on disk or refused, and
  // an edit replaced by a newer one (`newest`) while it waits is not sent.
  const saves = useRef(Promise.resolve());
  const newest = useRef<MotionPlaylist>(EMPTY);
  const [now, setNow] = useState<PlaylistState>(IDLE);
  const shown = ids.size > 0;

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
        (e: unknown) => live && setReadError(e),
      );
    return () => {
      live = false;
    };
  }, [character, shown, attempt]);

  // The desktop's run is followed only while the page shows; a late reply cannot update a different list.
  const refresh = useRef<(() => void) | null>(null);
  const [playbackError, setPlaybackError] = useState<unknown>(null);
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
        setPlaybackError(e);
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

  const items = useMemo(() => saved.items.filter((id) => ids.has(id)), [saved.items, ids]);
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
        failed('saveFailed')(e);
        if (newest.current === next) setSaved(onDisk.current);
      }
    });
  };
  // Her new order fills her places in the list; the ids she lacks keep theirs, her added ones go last.
  const put = (next: string[]) => {
    const kept: string[] = [];
    let i = 0;
    for (const id of saved.items) {
      if (!ids.has(id)) kept.push(id);
      else if (i < next.length) kept.push(next[i++]!);
    }
    save({ ...saved, items: kept.concat(next.slice(i)) });
  };
  // The desktop reads the list from disk. A refused last edit would play a different show.
  const play = (...from: Parameters<ReturnType<typeof getBridge>['avatar']['playPlaylist']>) =>
    void (async () => {
      let wanted = saved;
      for (;;) {
        const write = saves.current;
        await write;
        if (write === saves.current) break;
        wanted = newest.current;
      }
      if (wanted !== onDisk.current) return;
      await ready();
      const r = await getBridge().avatar.playPlaylist(...from);
      if (!r.ok) toast(i18next.t(r.reason === 'empty' ? 'mmd:setlist.emptyList' : 'mmd:setlist.refused'), { severity: 'danger' });
      refresh.current?.();
    })().catch(failed('playFailed'));
  const left = now.resume === null ? -1 : items.indexOf(now.resume);
  return {
    items,
    modes: { speed: saved.speed, loop: saved.loop },
    now,
    put,
    move: (i, by) => {
      const next = [...items];
      [next[i], next[i + by]] = [next[i + by]!, next[i]!];
      put(next);
    },
    setModes: (m) => save({ ...saved, ...m }),
    toggle: () => {
      if (now.playing) void getBridge().avatar.stopPlaylist().then(() => refresh.current?.(), failed('stopFailed'));
      else play();
    },
    resume: left < 0 ? null : left + 1,
    goOn: () => play({ resume: true }),
    off: playbackError || readError ? i18next.t('mmd:setlist.unread') : read === character ? null : i18next.t('mmd:setlist.reading'),
    source: {
      status: readError || playbackError ? 'error' : shown && read !== character ? 'pending' : 'success',
      data: undefined,
      error: readError ?? playbackError,
      refetch: () => {
        if (readError) setAttempt((n) => n + 1);
        if (playbackError) refresh.current?.();
      },
    },
  };
}
