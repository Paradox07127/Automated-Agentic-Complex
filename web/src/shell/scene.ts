import { createContext, useContext } from 'react';
import type { PreviewRoomState } from '../bridge';
import type { SceneMoment } from './types';

/** Where she stands in the room for the open page: the station, its camera, and the side of the picture she is on. */
export interface ScenePick {
  station: string;
  camera: string | undefined;
  /** A station that names no side counts as right. The page's panels stand on the other side. */
  side: 'left' | 'right';
}

/** The first station whose `when` holds `moment`, else the room's default one, through its first camera; null without a room
 *  scene or when the room has neither. */
export function pickStation(room: PreviewRoomState | null, moment: SceneMoment): ScenePick | null {
  if (!room?.scene) return null;
  const s = room.stations.find((x) => x.when.includes(moment)) ?? room.stations.find((x) => x.id === room.default);
  if (!s) return null;
  return { station: s.id, camera: s.cameras[0], side: s.side === 'left' ? 'left' : 'right' };
}

/** The room scene under the open page; null while the page has none (no room scene, or the page declares no moment). */
export const SceneContext = createContext<ScenePick | null>(null);

export function useScene(): ScenePick | null {
  return useContext(SceneContext);
}
