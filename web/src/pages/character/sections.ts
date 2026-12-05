// 行的位置表。加一行设置的完整步骤见 notes/design/app-depth-20261115/settings/DESIGN.md §5.1；不在 schema 里的 id 不显示；没排位的 @character 行按 id 前缀落到该页的「其他」。

export type CharTab = 'behavior' | 'render';

export const CHAR_TABS: ReadonlyArray<{ id: CharTab; title: string; en: string }> = [
  { id: 'behavior', title: '行为', en: 'Behavior' },
  { id: 'render', title: '画面', en: 'Render' },
];

export interface CharSection {
  tab: CharTab;
  id: string;
  title: string;
  rows: readonly string[];
  /** The live preview does not take these rows (they are not in supervisor.ts lookArguments): the head says 「仅桌面」. */
  desktopOnly?: true;
}

export const CHAR_SECTIONS: readonly CharSection[] = [
  { tab: 'behavior', id: 'behavior/common', title: '常用', rows: ['beh.stay', 'beh.framing', 'beh.range', 'avatar_click'] },
  { tab: 'behavior', id: 'behavior/window', title: '窗口互动', rows: ['beh.depth', 'beh.sit', 'beh.lean', 'beh.push', 'beh.inertia'] },
  { tab: 'behavior', id: 'behavior/touch', title: '触碰与注视', rows: ['beh.touch', 'beh.pat', 'beh.pinch', 'beh.greet', 'beh.mouse'] },
  { tab: 'behavior', id: 'behavior/show', title: '表现', rows: ['beh.watch', 'beh.physics', 'beh.face', 'beh.mood'] },
  { tab: 'behavior', id: 'behavior/overlay', title: '桌面浮层', rows: ['beh.rail', 'beh.bubble', 'beh.bubbleOpacity', 'beh.hint'] },
  // The preview takes rnd.aa and rnd.shadow but not the frame rate rows or rnd.size: no 「仅桌面」 on the mixed section.
  { tab: 'render', id: 'render/quality', title: '画质与性能', rows: ['rnd.quality', 'rnd.fps', 'rnd.idle', 'rnd.batt', 'rnd.aa', 'rnd.shadow', 'rnd.sharpen', 'rnd.size'] },
  { tab: 'render', id: 'render/light', title: '主光与轮廓', rows: ['rnd.lightYaw', 'rnd.lightPitch', 'rnd.lightStrength', 'rnd.outline'] },
  { tab: 'render', id: 'render/ground', title: '阴影与景深', rows: ['rnd.ground', 'rnd.dof'] },
  { tab: 'render', id: 'render/ambient', title: '环境光', rows: ['rnd.ambient', 'rnd.wrap'], desktopOnly: true },
  // rnd.closeup is not a launch argument: camera/closeup.ts pushes it to the desktop renderer only. SHOWN_WHEN keeps one framing's camera.
  {
    tab: 'render',
    id: 'render/camera',
    title: '镜头',
    rows: ['rnd.yaw', 'rnd.pitch', 'rnd.zoom', 'rnd.sway', 'rnd.closeup', 'rnd.bustYaw', 'rnd.bustPitch', 'rnd.bustDistance', 'rnd.bustFov'],
    desktopOnly: true,
  },
  // Not launch arguments: renderer/weather.ts sends them to the desktop renderer only.
  { tab: 'render', id: 'render/weather', title: '天气', rows: ['rnd.weather', 'rnd.weatherLevel'], desktopOnly: true },
  { tab: 'render', id: 'render/scene', title: '场景', rows: ['scn.mode'], desktopOnly: true },
];

/** Kept in the schema, the bridge and the renderer, but drawn nowhere and left out of the search. */
export const HIDDEN_ROWS: ReadonlySet<string> = new Set(['scn.parallax']);

/** Option rows drawn as one switch titled by the `on` option's label: 场景模式 with 舞台盒 hidden is the 展示台 switch. */
export const SWITCH_ROWS: Readonly<Record<string, { on: string; off: string }>> = { 'scn.mode': { on: 'stage', off: 'off' } };

/** 主光方向: one direction ball for these two rows. */
export const LIGHT_PAD = { yaw: 'rnd.lightYaw', pitch: 'rnd.lightPitch' } as const;

/** Option rows with numeric values drawn as a slider that snaps to the options; `percent` reads the value ×100. */
export const OPTION_SLIDERS: Readonly<Record<string, { format?: 'percent' }>> = {};

const bust = (saved: Readonly<Record<string, unknown>>) => saved['beh.framing'] === 'bust';
const full = (saved: Readonly<Record<string, unknown>>) => !bust(saved);

/** Drawn only while `shown` holds for the saved values by web id. 半身 frames without 呼吸微动 or 自动近景. */
export const SHOWN_WHEN: Readonly<Record<string, (saved: Readonly<Record<string, unknown>>) => boolean>> = {
  'rnd.weatherLevel': (saved) => saved['rnd.weather'] !== 'clear',
  // Light wrap takes its color from the ambient sample; 渲染尺寸 sizes the small window only, fullscreen draws at screen pixels.
  'rnd.wrap': (saved) => saved['rnd.ambient'] !== 'off',
  'rnd.size': (saved) => saved['beh.range'] === 'window',
  'rnd.yaw': full,
  'rnd.pitch': full,
  'rnd.zoom': full,
  'rnd.sway': full,
  'rnd.closeup': full,
  'rnd.bustYaw': bust,
  'rnd.bustPitch': bust,
  'rnd.bustDistance': bust,
  'rnd.bustFov': bust,
};

/** 半身 always stays in place: these rows are drawn but take no change. */
export const OFF_WHEN: Readonly<Record<string, (saved: Readonly<Record<string, unknown>>) => boolean>> = {
  'beh.stay': bust,
};

/** Drawn only in 开发者模式, each with the DEV mark. */
export const DEV_ONLY_ROWS: ReadonlySet<string> = new Set();

export const ROW_DESC: Readonly<Record<string, string>> = {
  'beh.sit': '坐在窗口顶部边缘',
  'beh.depth': '走过窗边时进到窗后一小段，可从窗边探身',
  'beh.push': '拖至窗边松手，Mac 需辅助功能权限',
  'beh.lean': '靠近窗口边缘时扶住窗口',
  'beh.mouse': '视线跟随光标',
  'beh.inertia': '松开后惯性滑行一段距离',
  'beh.mood': '精力较低时移动速度降低',
  avatar_click: '角色互动：触发摸头、问候等交互；快速输入：点击角色即可输入文本',
  'rnd.dof': '半身、近景或镜头放大到脚部出画时，虚化焦点外区域',
  'rnd.sway': '镜头放大到脚部出画后，画面缓慢轻微浮动',
  'rnd.quality': '一次设定 2× SSAA、自阴影精度与锐化；单独改其中一项即为自定义',
  'rnd.sharpen': '最终合成前加强边缘清晰度，0 与游戏默认一致',
};

export const OTHER_TITLE = '其他';

export function isCharTab(v: string | null | undefined): v is CharTab {
  return CHAR_TABS.some((t) => t.id === v);
}

export function placedTab(id: string): CharTab | null {
  return CHAR_SECTIONS.find((s) => s.rows.includes(id))?.tab ?? null;
}

export function tabOf(id: string): CharTab {
  return placedTab(id) ?? (id.startsWith('rnd.') || id.startsWith('scn.') ? 'render' : 'behavior');
}
