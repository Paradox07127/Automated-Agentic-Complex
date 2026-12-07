// 行的位置表。加一行设置的完整步骤见 notes/design/app-depth-20261115/settings/DESIGN.md §5.1；不在 schema 里的 id 不显示；没排位的 @character 行按 id 前缀落到该页的「其他」。

/** The settings page group a row is drawn in. */
export type CharTab = 'behavior' | 'render';

export interface CharSection {
  tab: CharTab;
  id: string;
  title: string;
  rows: readonly string[];
}

export const CHAR_SECTIONS: readonly CharSection[] = [
  { tab: 'behavior', id: 'behavior/common', title: '常用', rows: ['beh.stay', 'beh.framing', 'beh.range', 'avatar_click'] },
  { tab: 'behavior', id: 'behavior/window', title: '窗口互动', rows: ['beh.depth', 'beh.sit', 'beh.lean', 'beh.push', 'beh.inertia'] },
  { tab: 'behavior', id: 'behavior/touch', title: '触碰与注视', rows: ['beh.touch', 'beh.pat', 'beh.pinch', 'beh.greet', 'beh.mouse'] },
  { tab: 'behavior', id: 'behavior/show', title: '表现', rows: ['beh.watch', 'beh.physics', 'beh.face', 'beh.mood'] },
  { tab: 'behavior', id: 'behavior/overlay', title: '桌面浮层', rows: ['beh.rail', 'beh.bubble', 'beh.bubbleOpacity', 'beh.hint'] },
  { tab: 'render', id: 'render/quality', title: '画质与性能', rows: ['rnd.quality', 'rnd.fps', 'rnd.batt', 'rnd.aa', 'rnd.shadow', 'rnd.texture', 'rnd.sharpen'] },
  { tab: 'render', id: 'render/light', title: '主光与轮廓', rows: ['rnd.lightYaw', 'rnd.lightPitch', 'rnd.lightStrength', 'rnd.outline'] },
  { tab: 'render', id: 'render/ground', title: '阴影与景深', rows: ['rnd.ground', 'rnd.dof'] },
  // SHOWN_WHEN keeps one framing's camera.
  {
    tab: 'render',
    id: 'render/camera',
    title: '镜头',
    rows: ['rnd.yaw', 'rnd.pitch', 'rnd.zoom', 'rnd.sway', 'rnd.closeup', 'rnd.bustYaw', 'rnd.bustPitch', 'rnd.bustDistance', 'rnd.bustFov'],
  },
  { tab: 'render', id: 'render/weather', title: '天气', rows: ['rnd.weather', 'rnd.weatherLevel'] },
  { tab: 'render', id: 'render/scene', title: '场景', rows: ['scn.mode'] },
];

/** Kept in the schema, the bridge and the renderer, but drawn nowhere and left out of the search. */
export const HIDDEN_ROWS: ReadonlySet<string> = new Set(['scn.parallax']);

/** Option rows drawn as one switch titled by the `on` option's label: 场景模式 with 舞台盒 hidden is the 展示台 switch. */
export const SWITCH_ROWS: Readonly<Record<string, { on: string; off: string }>> = { 'scn.mode': { on: 'stage', off: 'off' } };

/** 主光方向: one direction ball for these two rows. */
export const LIGHT_PAD = { yaw: 'rnd.lightYaw', pitch: 'rnd.lightPitch' } as const;

/** Option rows drawn as a dropdown whatever their option count: 画面增强's three labels do not fit segments at 900 px. */
export const DROPDOWN_ROWS: ReadonlySet<string> = new Set(['rnd.aa']);

/** Option rows with numeric values drawn as a slider that snaps to the options; `percent` reads the value ×100. */
export const OPTION_SLIDERS: Readonly<Record<string, { format?: 'percent' }>> = {};

const bust = (saved: Readonly<Record<string, unknown>>) => saved['beh.framing'] === 'bust';
const full = (saved: Readonly<Record<string, unknown>>) => !bust(saved);

/** Drawn only while `shown` holds for the saved values by web id. 半身 frames without 呼吸微动 or 自动近景. */
export const SHOWN_WHEN: Readonly<Record<string, (saved: Readonly<Record<string, unknown>>) => boolean>> = {
  'rnd.weatherLevel': (saved) => saved['rnd.weather'] !== 'clear',
  'rnd.sharpen': (saved) => saved['rnd.quality'] === 'custom',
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
  'rnd.quality': '一次设定画面增强、自阴影精度与锐化；单独改其中一项即为自定义',
  'rnd.aa': '抚平角色边缘与发丝的锯齿；时域 TAA 更省 GPU',
  'rnd.texture': '斜着看的衣服和饰品纹理更清楚',
  'rnd.sharpen': '最终合成前加强边缘清晰度，0 与游戏默认一致',
};

/** The row's ⓘ. */
export const ROW_TIP: Readonly<Record<string, string>> = {
  'rnd.aa':
    '超采样 SSAA 以两倍分辨率绘制再缩小，边缘与发丝最平滑，GPU 占用最高；时域 TAA 以原分辨率绘制，每帧微移镜头并与前几帧混合，GPU 占用更低，快速动作时边缘可能略有拖影；关闭后边缘可见锯齿。修改后角色重新载入。',
  'rnd.texture':
    '原作沿用游戏自身的纹理采样；倍数越高，斜着看时布料与饰品的花纹越清楚，不再糊成一片。在 Mac 上测不出额外的 GPU 耗时（低于 0.05 毫秒），也不占用额外内存。修改后角色重新载入。',
};

export const OTHER_TITLE = '其他';

export function placedTab(id: string): CharTab | null {
  return CHAR_SECTIONS.find((s) => s.rows.includes(id))?.tab ?? null;
}

export function tabOf(id: string): CharTab {
  return placedTab(id) ?? (id.startsWith('rnd.') || id.startsWith('scn.') ? 'render' : 'behavior');
}
