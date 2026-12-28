import { useEffect, useRef, useState } from 'react';
import type { PlayControl } from '../../../../protocol/ui-bridge/motion.mts';
import { getBridge } from '../../bridge';
import { shellReason } from '../../domain/errorText';
import { motionImportReason } from '../../features/character/labels';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';

/** After the last change, so that a run of them saves once. */
const SAVE_MS = 400;

export interface Offset {
  /** Seconds the music comes before the dance; null without music, and until it is read. */
  value: number | null;
  set: (offsetS: number) => void;
  /** Ends once every change so far is saved: a play begun after it has the music where it was heard. */
  saved: () => Promise<unknown>;
}

/** The music's place in the dance `id`, whose saved one is `saved`. A change moves it at once in what plays (`shift`). */
export function useOffset(id: string | undefined, saved: number | null, shift: (c: PlayControl) => void, onSaved: () => Promise<unknown>): Offset {
  const [own, setOwn] = useState<{ id: string; at: number } | null>(null);
  const pending = useRef<{ id: string; at: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const saves = useRef<Promise<unknown>>(Promise.resolve());
  const save = () => {
    const p = pending.current;
    if (p === null) return saves.current;
    pending.current = null;
    clearTimeout(p.timer);
    const failed = (reason: string) => toast(i18next.t('mmd:inspector.offsetFailed', { reason }), { severity: 'danger' });
    const mine: Promise<unknown> = (saves.current = saves.current
      .then(() => getBridge().mmd.setOffset(p.id, p.at))
      .then((r) => r.ok || failed(motionImportReason(r.reason, r.detail)), (e: unknown) => failed(shellReason(e)))
      .then(onSaved)
      .then(() => pending.current === null && saves.current === mine && setOwn(null)));
    return mine;
  };
  // Another dance, or leaving the page.
  useEffect(() => () => void save(), [id]);
  const value = own !== null && own.id === id ? own.at : saved;
  return {
    value,
    set: (at) => {
      if (id === undefined || value === null || at === value) return;
      shift({ op: 'shift', by: at - value });
      setOwn({ id, at });
      if (pending.current) clearTimeout(pending.current.timer);
      pending.current = { id, at, timer: setTimeout(save, SAVE_MS) };
    },
    saved: save,
  };
}
