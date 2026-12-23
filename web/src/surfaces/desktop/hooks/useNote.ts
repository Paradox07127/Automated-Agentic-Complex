import { useEffect, useState } from 'react';

const OK_MS = 2500;

export interface Note {
  kind: 'ok' | 'err';
  text: string;
}

/** An overlay's one-line note; an `ok` one clears itself. */
export function useNote() {
  const [note, setNote] = useState<Note | null>(null);
  useEffect(() => {
    if (note?.kind !== 'ok') return;
    const timer = setTimeout(() => setNote(null), OK_MS);
    return () => clearTimeout(timer);
  }, [note]);
  return [note, setNote] as const;
}
