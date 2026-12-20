import { useEffect, useState } from 'react';

/** An overlay's one-line note; a note of kind `fades` clears itself after `ms`. */
export function useNote<Kind extends string>(fades: Kind, ms: number) {
  const [note, setNote] = useState<{ kind: Kind; text: string } | null>(null);
  useEffect(() => {
    if (note?.kind !== fades) return;
    const timer = setTimeout(() => setNote(null), ms);
    return () => clearTimeout(timer);
  }, [note, fades, ms]);
  return [note, setNote] as const;
}
