import { useEffect, useState } from 'react';
import { PICTURE_FILE, type PhotoFilter } from '../../../protocol/ui-bridge/desktop.mts';

/** The photo filters the app has; undefined until they are read, null in an app without the game's art. */
export function usePhotoFilters(): PhotoFilter[] | null | undefined {
  const [filters, setFilters] = useState<PhotoFilter[] | null>();
  useEffect(() => {
    let live = true;
    const read = document.documentElement.dataset.kit === undefined ? Promise.resolve(null)
      : fetch(`/game-ui/${PICTURE_FILE}`).then((r) => (r.ok ? r.json() as Promise<{ filters: PhotoFilter[] }> : null));
    void read.then((file) => live && setFilters(file?.filters ?? null));
    return () => { live = false; };
  }, []);
  return filters;
}
