import { useBrief } from '../../../ui/useBrief';

const OK_MS = 2500;

export interface Note {
  kind: 'ok' | 'err';
  text: string;
}

/** An overlay's one-line note; an `ok` one clears itself. */
export const useNote = () => useBrief<Note>(OK_MS, (n) => n.kind === 'err');
