// What the fake bridge shows on the 调整镜头, 调整大小, 拍照, annotation, 拖进系统设置 and 桌面打牌 pages, which native fills with its own state.
// `demo=edge` stands her against the right edge of the page; `demo=bust` opens 调整镜头 in 半身. On 拖进系统设置 `demo=play` flies the
// card in, grants after 3 s and flies it back, again and again; `demo=granted` holds the success mark. On the annotation page
// `demo=ink` draws a character's ink style on small, mid and wide controls, `demo=ink-plain` the same ones without a style.
import type { CameraOps, CameraOverlayState, CameraValue } from '../camera';
import type { CardFaces, CardsOps, CardsSeat } from '../cards';
import type { GrantGuideState, GrantOps } from '../grant';
import type { PhotoOverlayState } from '../photo';
import type { AnnotateOps, AnnotateOverlayState, Region } from '../desktop';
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

const RESIZE_DEMO: ResizeOverlayState = { frame: FRAME, scale: 1.2, ground: GROUND, maxPercent: 200 };

export const PHOTO_DEMO: PhotoOverlayState = { anchor: FRAME, capture: true };

/** One of each kind on a 960×640 page. */
export const ANNOTATE_DEMO: AnnotateOverlayState = {
  annotations: [
    { id: 'box', kind: 'box', rect: { x: 60, y: 60, width: 220, height: 44 }, text: '在这里输入地址', drawMs: 300 },
    { id: 'ring', kind: 'ring', rect: { x: 380, y: 70, width: 40, height: 24 }, drawMs: 300 },
    { id: 'arrow', kind: 'arrow', rect: { x: 600, y: 240, width: 120, height: 32 }, from: { x: 460, y: 380 }, drawMs: 300 },
    { id: 'label', kind: 'label', rect: { x: 820, y: 420, width: 100, height: 28 }, text: '保存', drawMs: 300 },
    { id: 'pointer', kind: 'pointer', rect: { x: 120, y: 480, width: 80, height: 28 }, from: { x: 480, y: 320 }, drawMs: 300 },
  ],
};

/** Small (24×24), mid and wide (400×28) controls on a 960×640 page, the guide's box and pointer on one of them. */
const ANNOTATE_SIZES: AnnotateOverlayState = {
  annotations: [
    { id: 'g1-box', kind: 'box', rect: { x: 60, y: 70, width: 220, height: 44 }, text: '在这里输入地址', drawMs: 350 },
    { id: 'icon', kind: 'ring', rect: { x: 470, y: 80, width: 24, height: 24 }, drawMs: 350 },
    { id: 'check', kind: 'box', rect: { x: 620, y: 90, width: 24, height: 24 }, drawMs: 350 },
    { id: 'close', kind: 'arrow', rect: { x: 880, y: 170, width: 24, height: 24 }, from: { x: 720, y: 380 }, drawMs: 350 },
    { id: 'bar', kind: 'arrow', rect: { x: 60, y: 270, width: 400, height: 28 }, from: { x: 560, y: 430 }, drawMs: 350 },
    { id: 'tabs', kind: 'ring', rect: { x: 500, y: 560, width: 400, height: 28 }, drawMs: 350 },
    { id: 'g2-box', kind: 'box', rect: { x: 760, y: 440, width: 80, height: 28 }, drawMs: 350 },
    { id: 'g2-pointer', kind: 'pointer', rect: { x: 760, y: 440, width: 80, height: 28 }, from: { x: 480, y: 320 }, drawMs: 350 },
    { id: 'save', kind: 'label', rect: { x: 100, y: 470, width: 100, height: 28 }, text: '保存', drawMs: 350 },
  ],
};

/** A character's ink, as its pack declares it. */
export const ANNOTATE_INK_DEMO: AnnotateOverlayState = { ...ANNOTATE_SIZES, style: { stroke: 'ink', color: '#1e1a17' } };

const done = async (): Promise<void> => {};

export function fakeAnnotate(query: () => URLSearchParams): AnnotateOps {
  const demo = () => ({ ink: ANNOTATE_INK_DEMO, 'ink-plain': ANNOTATE_SIZES })[query().get('demo') ?? ''] ?? ANNOTATE_DEMO;
  return { onState: (cb) => (cb(demo()), () => {}), dismiss: done };
}

/** A rounded square standing in for the app's icon. */
const DEMO_ICON = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128"><rect x="8" y="8" width="112" height="112" rx="26" fill="#1c1c1c"/><path d="M40 88 64 34l24 54" fill="none" stroke="#ffe600" stroke-width="10" stroke-linejoin="round"/></svg>')}`;

/** System Settings' window and the settings page's button on a 1280×800 page. */
const GRANT_DEMO: GrantGuideState = {
  phase: 'wait', kind: 'accessibility', drop: true, app: 'Agentic Complex', icon: DEMO_ICON,
  anchor: { x: 520, y: 90, width: 640, height: 520 }, from: { x: 120, y: 600, width: 96, height: 28 }, shown: true,
};

export function fakeGrant(query: () => URLSearchParams): GrantOps {
  return {
    onState: (cb) => {
      const demo = query().get('demo');
      if (demo === 'granted') return cb({ ...GRANT_DEMO, phase: 'granted' }), () => {};
      if (demo === 'add') return cb({ ...GRANT_DEMO, drop: false }), () => {};
      cb(GRANT_DEMO);
      if (demo !== 'play') return () => {};
      const timers: ReturnType<typeof setTimeout>[] = [];
      const loop = () => {
        timers.push(setTimeout(() => cb({ ...GRANT_DEMO, phase: 'granted' }), 3000));
        timers.push(setTimeout(() => cb({ ...GRANT_DEMO, phase: 'leave' }), 4100));
        timers.push(setTimeout(() => (cb({ ...GRANT_DEMO }), loop()), 5600));
      };
      loop();
      return () => timers.forEach(clearTimeout);
    },
    drag: done,
    close: done,
  };
}
/** Her head and her cards on the table where the desktop mock of 桌面打牌 draws them on a 1600×900 screen. */
const SEAT_DEMO: CardsSeat = { head: { x: 1040, y: 415, width: 110, height: 140 }, hand: { x: 932, y: 760, width: 313, height: 66 } };

/** 桌面打牌: her seat from the mock, scaled to the page; `seat=none` never places her. */
export function fakeCards(query: () => URLSearchParams): CardsOps {
  return {
    onSeat: (cb) => {
      if (query().get('seat') === 'none') return () => {};
      const sx = (window.innerWidth || 1600) / 1600, sy = (window.innerHeight || 900) / 900;
      const scale = (r: CardsSeat['head']) => ({ x: r.x * sx, y: r.y * sy, width: r.width * sx, height: r.height * sy });
      cb({ head: scale(SEAT_DEMO.head), hand: scale(SEAT_DEMO.hand) });
      return () => {};
    },
    // `faces=<package URL>`: that room package's cards.json `face2d` and its shop/catalogue.json when it has one (dev
    // screenshots); the app ships no card art or shop words of its own.
    onFaces: (cb) => {
      const base = query().get('faces');
      if (!base) return () => {};
      let alive = true;
      const url = (p: string) => new URL(p, new URL(base, window.location.href)).href;
      const urls = (by: Record<string, string>) => Object.fromEntries(Object.entries(by).map(([k, p]) => [k, url(p)]));
      type Entry = { name: string; desc?: string; icon?: string; extra?: boolean };
      const entries = (by: Record<string, Entry> | undefined) =>
        Object.fromEntries(Object.entries(by ?? {}).map(([k, e]) => [k, { name: e.name, desc: e.desc ?? '', icon: e.icon ? url(e.icon) : null, extra: e.extra === true }]));
      const catalogue = fetch(url('shop/catalogue.json')).then((r) => (r.ok ? r.json() : null), () => null);
      void Promise.all([fetch(url('cards.json')).then((r) => r.json()), catalogue])
        .then(([{ face2d: f }, c]) => {
          if (!alive) return;
          const suit = Object.fromEntries(Object.entries(f.suit as Record<string, Record<string, string>>).map(([s, by]) => [s, urls(by)]));
          const shop = c && {
            relics: entries(c.relics), goods: entries(c.goods), enhances: entries(c.enhances),
            effects: Object.fromEntries(Object.entries((c.effects ?? {}) as Record<string, { icon: string }>).map(([k, e]) => [k, url(e.icon)])), report: c.report ?? null,
          };
          cb({ size: f.size, face: url(f.face), back: url(f.back), rank: urls(f.rank), suit: suit as CardFaces['suit'], rankColor: f.rank_color, ...(shop && { shop }) });
        });
      return () => {
        alive = false;
      };
    },
  };
}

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
