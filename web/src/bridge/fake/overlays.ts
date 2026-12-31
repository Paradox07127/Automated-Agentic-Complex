// What the fake bridge shows on the 调整全身, 拍照, annotation, 拖进系统设置 and 桌面打牌 pages, which native fills with its own state.
import type { CameraOps, CameraOverlayState, CameraValue, DanceBarState, DanceOps, DownloadItem, DownloadsOps, GrantOps, PhotoOps, PhotoOverlayState, WaterOps, WaterState } from '../overlays';
import type { AvatarOps } from '../avatar';
import type { CardsOps, CardsSeat } from '../cards';
import type { AnnotateOps, AnnotateOverlayState, Region } from '../desktop';
import type { GrantGuideState } from '../../../../protocol/ui-bridge/shell.mts';
import { SONG } from './imports';
import { clamp } from '../../../../protocol/ui-bridge/values.mts';

/** Her frame on a 960×640 page. */
const FRAME = { x: 450, y: 40, width: 180, height: 280 };
/** Her frame at 100 % and how high she stands. */
const BASE = { width: 150, height: 240 };
const GROUND = 48;

const CAMERA_DEMO: CameraOverlayState = {
  area: FRAME,
  value: { yaw: 12, pitch: -4, zoom: 1.6 },
  editing: true,
  closeup: true,
  framing: 'full',
  standing: { scale: 1.2, ground: GROUND, minGround: -300, maxPercent: 200 },
};

const PHOTO_DEMO: PhotoOverlayState = {
  anchor: FRAME, capture: true, pose: 'pose_photo', filter: '', folder: '/Users/demo/Pictures/Agentic Complex',
  poses: [['stand', '站'], ['akimbo', '叉腰'], ['sit', '坐'], ['photo', '拍照姿势'], ['weapon', '拿出武器']].map(([id, title]) => ({ id: `pose_${id}`, title: title! })),
};

export function fakePhoto(character: string): PhotoOps {
  let state = PHOTO_DEMO, listener: ((s: PhotoOverlayState) => void) | null = null;
  const push = (change: Partial<PhotoOverlayState>) => listener?.(state = { ...state, ...change });
  const done = async () => {};
  return {
    onState: (cb) => {
      (listener = cb)(state);
      return () => { listener = null; };
    },
    pose: async (pose) => push({ pose }),
    filter: async (filter) => push({ filter }),
    folder: done,
    capture: async (scale) => ({ file: `Agentic Complex-${character}-20261116-120000.png`, width: 10.8 * scale, height: 19.2 * scale }),
    copy: done, reveal: done, close: done,
  };
}

const ANNOTATE_DEMO: AnnotateOverlayState = {
  annotations: [
    { id: 'box', kind: 'box', rect: { x: 60, y: 60, width: 220, height: 44 }, text: '在这里输入地址', drawMs: 300 },
    { id: 'ring', kind: 'ring', rect: { x: 380, y: 70, width: 40, height: 24 }, drawMs: 300 },
    { id: 'arrow', kind: 'arrow', rect: { x: 600, y: 240, width: 120, height: 32 }, from: { x: 460, y: 380 }, drawMs: 300 },
    { id: 'label', kind: 'label', rect: { x: 820, y: 420, width: 100, height: 28 }, text: '保存', drawMs: 300 },
    { id: 'pointer', kind: 'pointer', rect: { x: 120, y: 480, width: 80, height: 28 }, from: { x: 480, y: 320 }, drawMs: 300 },
  ],
};

const done = async (): Promise<void> => {};

const DANCE_DEMO: DanceBarState = { id: 'mmd_honeymoon', title: '蜜月アン・ドゥ・トロワ', previous: true, next: true, lyrics: { lines: SONG, offsetS: 0 }, bar: true, volume: 0.8, near: true, startsAt: null };
export const fakeDance: DanceOps = { onState: (cb) => (cb(DANCE_DEMO), () => {}), setVolume: done };
/** On its own page alone, where it stands paused: a browser has no renderer to move it. */
export const danceProgress: AvatarOps['onActionProgress'] = (cb) => {
  if (window.location.hash.startsWith('#/dance')) cb({ id: DANCE_DEMO.id, tS: 13, durationS: 200, paused: true, rate: 1, shiftS: 0, part: null });
  return () => {};
};

const DOWNLOAD: DownloadItem = { id: 'service.motion', of: 'component', state: 'downloading', fraction: 0.42, bytes: 640_000_000, version: null, reason: null, why: null };
const DOWNLOADS_DEMO: DownloadItem[] = [
  DOWNLOAD,
  { ...DOWNLOAD, id: 'app-update', of: 'app', state: 'ready', fraction: 1, version: '1.8.0' },
  { ...DOWNLOAD, id: 'voice.breeze', of: 'voice', state: 'failed', reason: 'disk_space', why: 'job' },
];
export const fakeDownloads: DownloadsOps = { onList: (cb) => (cb(DOWNLOADS_DEMO), () => {}), cancel: done, close: done };

export const fakeAnnotate: AnnotateOps = { onState: (cb) => (cb(ANNOTATE_DEMO), () => {}), dismiss: done };

const DEMO_ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect x="8" y="8" width="112" height="112" rx="26" fill="#1c1c1c"/><path d="M40 88 64 34l24 54" fill="none" stroke="#ffe600" stroke-width="10" stroke-linejoin="round"/></svg>')}`;

/** System Settings' window and the settings page's button on a 1280×800 page. */
const GRANT_DEMO: GrantGuideState = {
  phase: 'wait', kind: 'accessibility', drop: true, app: 'Agentic Complex', icon: DEMO_ICON,
  anchor: { x: 520, y: 90, width: 640, height: 520 }, from: { x: 120, y: 600, width: 96, height: 28 }, shown: true,
};

export const fakeGrant: GrantOps = { onState: (cb) => (cb(GRANT_DEMO), () => {}), drag: done, close: done };

/** Her head and her cards on the table where the renderer draws them on a 1920×1050 screen, scaled to 1600×900. */
const SEAT_DEMO: CardsSeat = { head: { x: 751, y: 518, width: 113, height: 117 }, hand: { x: 668, y: 802, width: 267, height: 22 } };

/** 桌面打牌: her seat from the mock, scaled to the page. */
export const fakeCards: CardsOps = {
  onSeat: (cb) => {
    const sx = (window.innerWidth || 1600) / 1600, sy = (window.innerHeight || 900) / 900;
    const scale = (r: CardsSeat['head']) => ({ x: r.x * sx, y: r.y * sy, width: r.width * sx, height: r.height * sy });
    cb({ head: scale(SEAT_DEMO.head), hand: scale(SEAT_DEMO.hand) });
    return () => {};
  },
};

/** Her frame at `scale`, feet on `ground`. */
function frameAt(scale: number, ground: number): Region {
  const width = BASE.width * scale, height = BASE.height * scale;
  const page = { width: window.innerWidth || 960, height: window.innerHeight || 640 };
  return { x: page.width * 0.4 - width / 2, y: page.height - ground - height, width, height };
}

/** The highest she stands. */
const third = () => Math.floor((window.innerHeight || 640) / 3);
/** The lowest at `scale`, as native's groundLimits. */
const lowest = (scale: number) => -Math.min(third(), 320 * scale);

/** 调整全身 on the page: `set` and `stand` change the values and push the state, as native does. */
export function fakeCamera(): CameraOps {
  let value: CameraValue = CAMERA_DEMO.value, standing = CAMERA_DEMO.standing!;
  const listeners = new Set<(s: CameraOverlayState) => void>();
  const state = (): CameraOverlayState => ({ ...CAMERA_DEMO, area: frameAt(standing.scale, standing.ground), value, standing: { ...standing, minGround: lowest(standing.scale) } });
  const push = () => listeners.forEach((l) => l(state()));
  return {
    onState: (cb) => {
      listeners.add(cb);
      cb(state());
      return () => void listeners.delete(cb);
    },
    drag: done,
    endDrag: done,
    scroll: done,
    magnify: done,
    set: async (v) => {
      value = {
        ...value,
        ...(v.yaw !== undefined && { yaw: clamp(v.yaw, -180, 180) }),
        ...(v.pitch !== undefined && { pitch: clamp(v.pitch, -20, 20) }),
        ...(v.zoom !== undefined && { zoom: clamp(v.zoom, 1, 4) }),
      };
      push();
    },
    stand: async ({ scale = standing.scale, ground = standing.ground }) => {
      const size = clamp(scale, 0.5, 2);
      standing = { ...standing, scale: size, ground: clamp(ground, lowest(size), third()) };
      push();
    },
    act: done,
  };
}

/** 滋水 on the page: she stands in the middle and gets wet while the water is on her. */
export function fakeWater(): WaterOps {
  const listeners = new Set<(s: WaterState) => void>();
  let state: WaterState = { her: { x: 0, y: 0, width: 184, height: 540 }, wet: 0, landing: false }, timer: ReturnType<typeof setInterval> | undefined;
  const push = (next: Partial<WaterState>) => {
    state = { ...state, ...next };
    listeners.forEach((l) => l(state));
  };
  return {
    onState: (cb) => {
      const { her } = state;
      state = { ...state, her: { ...her, x: (window.innerWidth - her.width) / 2, y: window.innerHeight - her.height - 40 } };
      listeners.add(cb);
      cb(state);
      return () => void listeners.delete(cb);
    },
    spray: async (at) => {
      clearInterval(timer);
      const { her } = state, landing = at !== null && at.x > her.x && at.x < her.x + her.width && at.y > her.y && at.y < her.y + her.height;
      if (landing !== state.landing) push({ landing });
      if (landing) timer = setInterval(() => push({ wet: Math.min(1, state.wet + 0.02) }), 100);
    },
    close: done,
  };
}
