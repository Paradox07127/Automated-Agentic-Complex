import type { PreviewRoomState } from '../avatar';
import type { PreviewControl } from '../motionOverrides';

/** The inn's stations as its stations.json lists them. */
const INN: PreviewRoomState['stations'] = [
  { id: 'hall', cameras: ['main', 'wide'], when: ['default'], side: 'right' },
  { id: 'greet', cameras: ['main', 'low'], when: ['greet'], side: 'left' },
  { id: 'chat', cameras: ['main', 'close'], when: ['talk'], side: 'left' },
  { id: 'read', cameras: ['main', 'wide'], when: ['rest'], side: 'left' },
  { id: 'cards', cameras: ['main'], when: ['play'], side: 'left' },
];

/**
 * `avatar.preview.room` and its `station` control. `scene=inn` in the URL selects the demo inn, where a station control moves
 * her; without it there is no room scene. A browser draws no preview, so `on` stays false.
 */
export function fakeRoom(query: () => URLSearchParams) {
  let station: string | null = null;
  let camera: string | null = null;
  const inn = () => query().get('scene') === 'inn';
  const room = async (): Promise<PreviewRoomState> =>
    inn()
      ? { scene: 'inn', on: false, station: station ?? 'hall', camera: camera ?? 'main', default: 'hall', stations: INN }
      : { scene: null, on: false, station: null, camera: null, default: null, stations: [] };
  const control = async (c: PreviewControl): Promise<void> => {
    if (c.op !== 'station') return;
    const s = inn() ? INN.find((x) => x.id === c.station) : undefined;
    if (!s) throw { code: 'preview_request_invalid', detail: `unknown_station ${c.station}` };
    station = s.id;
    camera = c.camera ?? s.cameras[0]!;
  };
  return { room, control };
}
