import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getBridge } from '../../bridge';
import { ROSTER_KEY } from '../../data/roster';
import { useRuntimeSnapshot } from '../../data/runtimeSnapshot';

export function useLook() {
  const [runtime] = useRuntimeSnapshot();
  const s = getBridge().capabilities.avatar ? runtime : null;
  const appearance = s?.avatar.appearance, percent = s && Math.round(s.avatar.scale * 100);
  const [id, setId] = useState<string | null>(null);
  const [scale, setScale] = useState(100);
  useEffect(() => { if (appearance) setId(appearance); }, [appearance]);
  useEffect(() => { if (percent !== null) setScale(percent); }, [percent]);
  return { id, setId, scale, setScale, visible: s && !s.visibility.hidden };
}

/** The roster lists the layers of the appearance she wears: another one, put on here or from the menus, reads it again. */
export function useRosterFollowsLook(id: string | null) {
  const qc = useQueryClient();
  const worn = useRef(id);
  useEffect(() => {
    if (worn.current != null && id !== worn.current) void qc.invalidateQueries({ queryKey: ROSTER_KEY });
    worn.current = id;
  }, [id, qc]);
}
