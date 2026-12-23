import { useState } from 'react';
import { useSystemTheme } from '../../../shell/useSystemTheme';
import { pageQuery } from '../../../ui/pageQuery';

/** Applies the URL's `theme` to a desktop panel; returns whether it is still (`still=1`). */
export function useDeskPage(): boolean {
  const [q] = useState(pageQuery);
  const still = q.get('still') === '1';
  useSystemTheme(q.get('theme'));
  return still;
}
