import { useEffect, useState, type Dispatch } from 'react';
import type { DesktopState } from '../../../bridge';
import type { Bar, CommAction } from '../comm/commReducer';
import { useComm } from '../comm/useComm';

/** A voiced line stays this long after her voice ended. */
const AFTER_VOICE_MS = 1000;
/** A voiced line without an ended this long after it finished, or after her voice last started, goes by its words alone. */
const VOICE_MAX_MS = 60_000;

type Playback = NonNullable<DesktopState['playback']>;

/** Holds the reducer's linger clock while the line is `shown`: the bubble's timer puts it away. */
export function useHold(bar: Bar | null, shown: boolean, paused: boolean, dispatch: Dispatch<CommAction>) {
  const id = bar?.id ?? null;
  const held = (bar?.phase === 'linger' && shown) || paused;
  useEffect(() => {
    if (id) dispatch({ type: 'hold', id, held });
  }, [id, held, dispatch]);
}

/** `preparing`: text, and no clause of it started; `heldForVoice`: finished, and her voice not `AFTER_VOICE_MS` past its end, for `VOICE_MAX_MS` at most. */
function useVoice(bar: Bar | null, playback: Playback, voiceOn: boolean) {
  const utterance = bar?.utterance ?? null;
  const heard = utterance != null ? playback[utterance] : undefined;
  // A recording of hers is heard without a voice engine and leaves `speak` false.
  const spoken = (bar?.speak === true && voiceOn) || heard !== undefined;
  const voiced = bar?.kind === 'main' && spoken && (bar.phase === 'streaming' || (bar.phase === 'linger' && utterance != null));
  const token = voiced && bar.phase === 'linger' && heard !== 'stopped' ? `${bar.id}|${heard ?? ''}` : null;
  const [released, setReleased] = useState<string | null>(null);
  useEffect(() => {
    if (token == null) return;
    const t = setTimeout(() => setReleased(token), token.endsWith('|ended') ? AFTER_VOICE_MS : VOICE_MAX_MS);
    return () => clearTimeout(t);
  }, [token]);
  return { preparing: voiced && bar.text.trim() !== '' && heard === undefined, heldForVoice: token != null && released !== token };
}

/** Her line for the bubble and a side session's answer under it. The caller holds the main line with `useHold` once it knows whether it shows. */
export function useSpeech(still: boolean, paused: boolean, playback: Playback, voiceOn: boolean) {
  const [comm, dispatch] = useComm(still);
  const bar = comm.bars.find((b) => b.kind === 'main') ?? comm.bars[0] ?? null;
  const side = comm.bars.find((b) => b !== bar && b.kind === 'side') ?? null;
  useHold(side, true, paused, dispatch);
  const voice = useVoice(bar, playback, voiceOn);
  return { bar, side, before: comm.before, deleted: comm.deleted, dispatch, ...voice };
}
