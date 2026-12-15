// What the fake bridge shows on the 调整镜头, 调整大小, 拍照 and 电脑操作 pages, which native fills with its own state.
// `demo=edge` stands her against the right edge of the page; `demo=bust` opens 调整镜头 in 半身.
import type { CameraOps, CameraOverlayState, CameraValue } from '../camera';
import type { ComputerUsePanel } from '../computerUse';
import type { PhotoOverlayState } from '../photo';
import type { Region } from '../desktop';
import type { ResizeOps, ResizeOverlayState } from '../resize';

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
};

const RESIZE_DEMO: ResizeOverlayState = { frame: FRAME, scale: 1.2, ground: GROUND, fullscreen: true, maxPercent: 200 };

export const PHOTO_DEMO: PhotoOverlayState = { anchor: FRAME, capture: true };

export const COMPUTER_DEMO: ComputerUsePanel = {
  phase: 'waitingPermission',
  targetApp: 'Safari',
  action: '在「设置」里打开「通知」，关掉邮件的横幅提醒',
  scopeChips: ['Safari 当前窗口', '本次会话', '15 分钟'],
  permissions: { observation: 'allowed', text: 'off', image: 'off', control: 'off' },
  pendingGrants: [],
  showsPermissionChoices: true,
  canResume: false,
  challenge: 'demo',
};

const done = async (): Promise<void> => {};
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Her frame at `scale`, feet on `ground`: centred on x, against the right edge with `edge`. */
function standing(scale: number, ground: number, edge: boolean): Region {
  const width = BASE.width * scale, height = BASE.height * scale;
  const page = { width: window.innerWidth || 960, height: window.innerHeight || 640 };
  return { x: edge ? page.width - width : page.width * 0.4 - width / 2, y: page.height - ground - height, width, height };
}

/** 调整大小 on the page: `set` and `setGround` move her frame and push the state, as native does. */
export function fakeResize(query: () => URLSearchParams): ResizeOps {
  const edge = () => query().get('demo') === 'edge';
  let scale = RESIZE_DEMO.scale, ground = RESIZE_DEMO.ground;
  const listeners = new Set<(s: ResizeOverlayState) => void>();
  const state = (): ResizeOverlayState => ({ ...RESIZE_DEMO, frame: standing(scale, ground, edge()), scale, ground });
  const push = () => listeners.forEach((l) => l(state()));
  return {
    onState: (cb) => {
      listeners.add(cb);
      cb(state());
      return () => void listeners.delete(cb);
    },
    set: async (s) => {
      scale = clamp(s, 0.5, 2);
      push();
    },
    setGround: async (px) => {
      ground = clamp(px, 0, (window.innerHeight || 640) / 2);
      push();
    },
    act: done,
  };
}

/** 调整镜头 on the page: `set` changes the value and pushes the state, as native does. */
export function fakeCamera(query: () => URLSearchParams): CameraOps {
  const bust = () => query().get('demo') === 'bust';
  const edge = () => query().get('demo') === 'edge';
  let value: CameraValue | null = null;
  const listeners = new Set<(s: CameraOverlayState) => void>();
  const state = (): CameraOverlayState => {
    value ??= bust() ? { yaw: 12, pitch: -4, distance: 1, fov: 35, head: 0.62, size: 1, rise: 0 } : CAMERA_DEMO.value;
    const frame = standing(1.2, GROUND, edge());
    return { ...CAMERA_DEMO, area: frame, value, framing: bust() ? 'bust' : 'full', closeup: !bust() };
  };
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
      const now = state().value, pitch = bust() ? 30 : 20;
      value = {
        ...now,
        ...(v.yaw !== undefined && { yaw: clamp(v.yaw, -180, 180) }),
        ...(v.pitch !== undefined && { pitch: clamp(v.pitch, -pitch, pitch) }),
        ...(v.zoom !== undefined && now.zoom !== undefined && { zoom: clamp(v.zoom, 1, 4) }),
        ...(v.distance !== undefined && now.distance !== undefined && { distance: clamp(v.distance, 0.5, 3) }),
        ...(v.fov !== undefined && now.fov !== undefined && { fov: clamp(v.fov, 20, 60) }),
        ...(v.head !== undefined && now.head !== undefined && { head: clamp(v.head, 0.4, 0.75) }),
        ...(v.size !== undefined && now.size !== undefined && { size: clamp(v.size, 0.5, 2) }),
        ...(v.rise !== undefined && now.rise !== undefined && { rise: clamp(v.rise, 0, 0.7) }),
      };
      push();
    },
    act: done,
  };
}
