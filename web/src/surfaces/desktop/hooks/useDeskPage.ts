import { useEffect, useState } from 'react';
import { useSystemTheme } from '../../../shell/useSystemTheme';
import { stackQuery } from '../../stack/stackQuery';

/** Applies the URL's `theme` and `still=1` (`<html class="still">`) to a desktop panel; returns whether it is still. */
export function useDeskPage(): boolean {
  const [q] = useState(stackQuery);
  const still = q.get('still') === '1';
  useSystemTheme(q.get('theme'));
  useEffect(() => {
    document.documentElement.classList.toggle('still', still);
  }, [still]);
  return still;
}
