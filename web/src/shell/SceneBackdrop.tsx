// The room scene under the open page: the shell draws the live preview, her in the selected room, into this full-size layer,
// and the page's panels stand over it on the side she is not on.
import { useEffect, useRef, useState } from 'react';
import { getBridge, type PreviewRoomState } from '../bridge';
import { useRoster } from '../data/roster';
import { usePreviewRoom, useLivePreview } from '../features/character/usePreview';
import { usePlugins } from './plugins';
import type { ScenePick } from './scene';
import styles from './Layout.module.css';

/** `avatar.preview.room`, read again on each `page`, each plug-in change and each time the window shows again; null before
 *  the shell answers. */
export function useRoomScene(page: string): PreviewRoomState | null {
  const [room, setRoom] = useState<PreviewRoomState | null>(null);
  const plugins = usePlugins();
  const [shown, setShown] = useState(0);
  useEffect(() => {
    const again = () => {
      if (!document.hidden) setShown((n) => n + 1);
    };
    document.addEventListener('visibilitychange', again);
    return () => document.removeEventListener('visibilitychange', again);
  }, []);
  useEffect(() => {
    const bridge = getBridge();
    if (bridge.surface !== 'main' || !bridge.capabilities.avatar) return;
    let alive = true;
    bridge.avatar.preview.room().then(
      (s) => alive && setRoom(s),
      () => alive && setRoom(null),
    );
    return () => {
      alive = false;
    };
  }, [page, plugins, shown]);
  return room;
}

/**
 * The live preview of her in the room at `pick`, under the whole page. Opens at `pick`'s station; once drawn, another page's
 * station moves her there (`go`, under the shell's fade) without showing again. Unmounting hides the preview.
 */
export function SceneBackdrop({ pick }: { pick: ScenePick }) {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  const character = useRoster(getBridge().capabilities.avatar).data?.find((c) => c.active)?.id ?? '';
  const preview = useLivePreview(character ? el : null, { character, action: undefined, blocked: false, room: { station: pick.station, camera: pick.camera } });
  const room = usePreviewRoom(preview.phase);
  // The station last asked for: a move the shell refused is not asked again until the page asks for another.
  const asked = useRef<string | null>(null);
  useEffect(() => {
    if (preview.phase !== 'live') {
      asked.current = null;
      return;
    }
    if (!room.state?.on || room.state.station === pick.station || asked.current === pick.station) return;
    asked.current = pick.station;
    void room.go(pick.station, pick.camera).catch((e) => console.error('scene backdrop room.go failed', e));
  }, [preview.phase, room.state, pick.station, pick.camera]);
  return (
    <div
      ref={setEl}
      className={styles.backdrop}
      data-preview-layer=""
      data-scene-backdrop=""
      data-side={pick.side}
      data-station={pick.station}
      data-camera={pick.camera}
      // Outside the shell nothing draws her: the demo room shows a still ground in her place.
      data-placeholder={window.agenticComplex ? undefined : ''}
      aria-hidden="true"
    />
  );
}
