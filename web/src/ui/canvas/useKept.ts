import { useState } from 'react';

/** State that stays under `key` after the page is left and after a restart. */
export function useKept<T>(key: string, empty: T): [T, (next: T) => void] {
  const [value, setValue] = useState<T>(() => JSON.parse(localStorage.getItem(key) ?? 'null') ?? empty);
  const keep = (next: T) => {
    localStorage.setItem(key, JSON.stringify(next));
    setValue(next);
  };
  return [value, keep];
}
