import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { getBridge, type AvatarState } from '../../bridge';
import { ROSTER_KEY } from '../../data/roster';

export function useLook() {
  const canAvatar = getBridge().capabilities.avatar;
  const [id, setId] = useState<string | null>(null);
  const [scale, setScale] = useState(100);
  const [visible, setVisible] = useState<boolean | null>(null);
  useEffect(() => {
    if (!canAvatar) return;
    // Set by a push or the unmount: a later state() reply is dropped.
    let pushed = false;
    const apply = (a: AvatarState) => {
      if (a.appearanceId) setId(a.appearanceId);
      setVisible(a.visible);
      setScale(Math.round(a.scale * 100));
    };
    getBridge()
      .avatar.state()
      .then(
        (a) => !pushed && apply(a),
        (e: unknown) => console.error('avatar state read failed', e),
      );
    const off = getBridge().avatar.onState((a) => {
      pushed = true;
      apply(a);
    });
    return () => {
      pushed = true;
      off();
    };
  }, [canAvatar]);
  return { id, setId, scale, setScale, visible };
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
