import { create } from 'zustand';
import type { PickedHandle } from '../../bridge';
import { keepsPage } from '../../shell/pageInUse';

type Run =
  | { phase: 'idle' | 'busy' }
  | { phase: 'done'; clip: { id: string; seconds: number; title: string }; kept: boolean }
  | { phase: 'failed'; reason: string };

/** The section's source and what it made of the picked video, for the life of the page. A clip belongs to the character, video and
 *  settings it was made from. */
interface MocapVideo {
  mode: 'live' | 'file';
  video: PickedHandle | null;
  made: { character: string; handle: string; hands: boolean | undefined; run: Run } | null;
}

export const useMocapVideo = create<MocapVideo>(() => ({ mode: 'live', video: null, made: null }));
keepsPage(() => useMocapVideo.getState().made?.run.phase === 'busy');
