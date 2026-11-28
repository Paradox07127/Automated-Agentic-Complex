// 行的位置表。加一行设置的完整步骤见 notes/design/app-depth-20261115/settings/DESIGN.md §5.1；不在 schema 里的 id 不显示；没排位的 @character 行按 id 前缀落到该页的「其他」。

export type CharTab = 'behavior' | 'render' | 'scene';

export const CHAR_TABS: ReadonlyArray<{ id: CharTab; title: string; en: string }> = [
  { id: 'behavior', title: '行为', en: 'Behavior' },
  { id: 'render', title: '画面', en: 'Render' },
  { id: 'scene', title: '场景', en: 'Scene' },
];

export interface CharSection {
  tab: CharTab;
  id: string;
  title: string;
  /** Decorative Latin beside the title. */
  en: string;
  rows: readonly string[];
  /** The live preview does not take these rows (they are not in supervisor.ts lookArguments): the head says 「仅桌面」. */
  desktopOnly?: true;
}

// 画面: the sections the preview follows first, then the desktop-only ones.
export const CHAR_SECTIONS: readonly CharSection[] = [
  { tab: 'behavior', id: 'behavior/move', title: '活动', en: 'Movement', rows: ['beh.stay', 'beh.range', 'beh.sit', 'beh.lean', 'beh.inertia', 'beh.physics', 'beh.watch'] },
  { tab: 'behavior', id: 'behavior/touch', title: '触碰与注视', en: 'Touch & Gaze', rows: ['avatar_click', 'beh.touch', 'beh.pat', 'beh.pinch', 'beh.greet', 'beh.mouse'] },
  { tab: 'behavior', id: 'behavior/state', title: '状态与表情', en: 'State & Face', rows: ['beh.mood', 'beh.face'] },
  { tab: 'behavior', id: 'behavior/overlay', title: '桌面浮层', en: 'Overlay', rows: ['beh.rail', 'beh.hint'] },
  { tab: 'render', id: 'render/light', title: '主光与轮廓', en: 'Key Light & Outline', rows: ['rnd.lightYaw', 'rnd.lightPitch', 'rnd.lightStrength', 'rnd.outline'] },
  { tab: 'render', id: 'render/ground', title: '落地与景深', en: 'Ground & Depth', rows: ['rnd.ground', 'rnd.dof'] },
  { tab: 'render', id: 'render/quality', title: '画质', en: 'Quality', rows: ['rnd.aa', 'rnd.shadow'] },
  { tab: 'render', id: 'render/ambient', title: '环境光', en: 'Ambient', rows: ['rnd.ambient', 'rnd.wrap'], desktopOnly: true },
  // Not launch arguments: renderer/weather.ts sends them to the desktop renderer only.
  { tab: 'render', id: 'render/weather', title: '天气', en: 'Weather', rows: ['rnd.weather', 'rnd.weatherLevel'], desktopOnly: true },
  // rnd.closeup is not a launch argument either: camera/closeup.ts pushes it to the desktop renderer only. SHOWN_WHEN keeps one framing's camera.
  {
    tab: 'render',
    id: 'render/camera',
    title: '镜头',
    en: 'Camera',
    rows: ['beh.framing', 'rnd.cam', 'rnd.yaw', 'rnd.pitch', 'rnd.zoom', 'rnd.sway', 'rnd.closeup', 'rnd.bustYaw', 'rnd.bustPitch', 'rnd.bustZoom', 'rnd.bustCut', 'rnd.track'],
    desktopOnly: true,
  },
  { tab: 'render', id: 'render/perf', title: '性能', en: 'Performance', rows: ['rnd.fps', 'rnd.idle', 'rnd.batt', 'rnd.size'], desktopOnly: true },
  { tab: 'scene', id: 'scene/scene', title: '场景', en: 'Scene', rows: ['scn.mode', 'scn.parallax'] },
];

/** 主光方向: one 3×3 pad for these two rows. */
export const LIGHT_PAD = { yaw: 'rnd.lightYaw', pitch: 'rnd.lightPitch' } as const;

/** Rows drawn as segments with these short labels in place of the schema's. */
export const SEG_LABELS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  'rnd.lightStrength': { '0.5': '50', '0.75': '75', '1': '100', '1.25': '125', '1.5': '150' },
};

const bust = (saved: Readonly<Record<string, unknown>>) => saved['beh.framing'] === 'bust';
const full = (saved: Readonly<Record<string, unknown>>) => !bust(saved);

/** Drawn only while `shown` holds for the saved values by web id. 半身 frames without 呼吸微动 or 自动近景. */
export const SHOWN_WHEN: Readonly<Record<string, (saved: Readonly<Record<string, unknown>>) => boolean>> = {
  'rnd.weatherLevel': (saved) => saved['rnd.weather'] !== 'clear',
  'rnd.yaw': full,
  'rnd.pitch': full,
  'rnd.zoom': full,
  'rnd.sway': full,
  'rnd.closeup': full,
  'rnd.bustYaw': bust,
  'rnd.bustPitch': bust,
  'rnd.bustZoom': bust,
  'rnd.bustCut': bust,
};

/** 半身 always stays in place: these rows are drawn but take no change. */
export const OFF_WHEN: Readonly<Record<string, (saved: Readonly<Record<string, unknown>>) => boolean>> = {
  'beh.stay': bust,
};

/** Drawn only in 开发者模式, each with the DEV mark. */
export const DEV_ONLY_ROWS: ReadonlySet<string> = new Set(['rnd.aa', 'rnd.size', 'rnd.shadow']);

export const ROW_DESC: Readonly<Record<string, string>> = {
  'beh.sit': '坐在窗口顶部边缘',
  'beh.lean': '靠近窗口边缘时扶住窗口',
  'beh.mouse': '视线跟随光标',
  'beh.inertia': '松开后惯性滑行一段距离',
  'beh.mood': '精力较低时移动速度降低',
  avatar_click: '角色互动：触发摸头、问候等交互；快速输入：点击角色即可输入文本',
  'rnd.dof': '镜头处于近景时虚化角色焦点外区域；全身景别下效果不明显',
};

export const OTHER_TITLE = '其他';

export function isCharTab(v: string | null | undefined): v is CharTab {
  return CHAR_TABS.some((t) => t.id === v);
}

export function placedTab(id: string): CharTab | null {
  return CHAR_SECTIONS.find((s) => s.rows.includes(id))?.tab ?? null;
}

export function tabOf(id: string): CharTab {
  return placedTab(id) ?? (id.startsWith('rnd.') ? 'render' : id.startsWith('scn.') ? 'scene' : 'behavior');
}
