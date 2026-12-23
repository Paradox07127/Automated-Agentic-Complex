// 行的位置表。不在 schema 里的 id 不显示；没排位的行按 settings.json 的 page 排在该分区末尾。

import { SETTINGS } from '../../../../protocol/settings/settings.generated.mts';
import i18next from '../../i18n';

export type CharTab = 'behavior' | 'render';

type SectionId =
  | 'behavior/common' | 'behavior/window' | 'behavior/touch' | 'behavior/show' | 'behavior/overlay'
  | 'render/quality' | 'render/light' | 'render/camera' | 'render/weather';

interface CharSection {
  tab: CharTab;
  id: SectionId;
  title: () => string;
  rows: readonly string[];
}

const section = (tab: CharTab, id: SectionId, rows: readonly string[], page: string = id): CharSection =>
  ({ tab, id, title: () => i18next.t(`character:sections.${id.replace('/', '.') as SectionKey}`),
    rows: [...new Set([...rows, ...SETTINGS.filter((s) => s.page === page).map((s) => s.id)])] });
type Dotted<S> = S extends `${infer A}/${infer B}` ? `${A}.${B}` : never;
type SectionKey = Dotted<SectionId>;

export const CHAR_SECTIONS: readonly CharSection[] = [
  section('behavior', 'behavior/common', ['beh.stay', 'beh.framing', 'avatar_click']),
  section('behavior', 'behavior/window', ['beh.sit', 'beh.lean', 'beh.push', 'beh.inertia'], 'behavior/windowInteraction'),
  section('behavior', 'behavior/touch', ['beh.touch', 'beh.pat', 'beh.pinch', 'beh.greet', 'beh.mouse']),
  section('behavior', 'behavior/show', ['beh.watch', 'beh.physics', 'beh.importedPhysics', 'beh.clothLightness', 'beh.steps', 'beh.stepsVolume', 'beh.stepsGround', 'beh.face', 'beh.mood'], 'behavior/expression'),
  section('behavior', 'behavior/overlay', ['beh.rail', 'beh.bubble', 'beh.bubbleOpacity', 'beh.hint'], 'behavior/overlays'),
  section('render', 'render/quality', ['rnd.quality', 'rnd.fps', 'rnd.batt', 'rnd.scale', 'rnd.aa', 'rnd.detail', 'rnd.texLimit', 'rnd.bloom', 'rnd.particles', 'rnd.ground',
    'rnd.lights', 'rnd.selfShadow', 'rnd.shadow', 'rnd.texture', 'rnd.sharpen']),
  section('render', 'render/light', ['rnd.lightYaw', 'rnd.lightPitch', 'rnd.lightStrength', 'rnd.outline']),
  section('render', 'render/weather', ['rnd.weather']),
  section('render', 'render/camera', ['rnd.yaw', 'rnd.pitch', 'rnd.zoom', 'rnd.sway', 'rnd.closeup', 'rnd.bustYaw', 'rnd.bustPitch', 'rnd.bustDistance', 'rnd.bustFov', 'rnd.bustHead', 'rnd.bustSize', 'rnd.bustRise', 'rnd.bustCover', 'rnd.bustEdge']),
];

export const LOOK_SECTIONS: ReadonlySet<SectionId> = new Set(['render/light', 'render/weather', 'render/camera']);

export type Impact = 'gpu' | 'gpuSmall' | 'gpuParticles' | 'memory' | 'look';

/** A section's 自定义 fold: these rows, shut while the `tier` row holds a preset rather than `custom`; a row with an impact is tagged with it. */
export const CUSTOM_FOLD: { section: SectionId; tier: string; rows: Readonly<Record<string, Impact | null>> } = {
  section: 'render/quality',
  tier: 'rnd.quality',
  rows: {
    'rnd.scale': 'gpu', 'rnd.aa': 'gpu', 'rnd.detail': 'gpuSmall', 'rnd.texLimit': 'memory', 'rnd.bloom': 'gpuSmall', 'rnd.particles': 'gpuParticles', 'rnd.ground': 'memory',
    'rnd.lights': 'look', 'rnd.selfShadow': 'look', 'rnd.shadow': 'look', 'rnd.texture': null, 'rnd.sharpen': null,
  },
};

/** Shut in their section's 更多 until opened, or until search or a link lands on one. */
export const MORE_ROWS: ReadonlySet<string> = new Set(['beh.importedPhysics', 'beh.clothLightness', 'beh.stepsVolume', 'beh.stepsGround',
  'rnd.bustFov', 'rnd.bustHead', 'rnd.bustSize', 'rnd.bustRise', 'rnd.bustCover', 'rnd.bustEdge']);

/** Rows drawn as one direction ball (`yaw` across, `pitch` up), with the `sub` row's slider under it in the same row;
 *  `text` names its title and line under `character:rows`. 主光方向, and 镜头角度 for each framing. */
export interface Pad { yaw: string; pitch: string; sub?: string; text: 'light' | 'camera' }
const LIGHT_PAD = { yaw: 'rnd.lightYaw', pitch: 'rnd.lightPitch', sub: 'rnd.lightStrength', text: 'light' } as const satisfies Pad;
export const PADS: readonly Pad[] = [LIGHT_PAD, { yaw: 'rnd.yaw', pitch: 'rnd.pitch', text: 'camera' }, { yaw: 'rnd.bustYaw', pitch: 'rnd.bustPitch', text: 'camera' }];

/** 触碰互动: one switch for these two rows, on while either is; each works without the other (a click's region, a rub on her head). */
export const TOUCH_PAIR = { regions: 'beh.touch', pat: 'beh.pat' } as const;

/** Option rows drawn as a dropdown whatever their option count: 画面增强's three labels do not fit segments at 900 px. */
export const DROPDOWN_ROWS: ReadonlySet<string> = new Set(['rnd.aa', 'rnd.detail', 'rnd.texLimit']);

const bust = (saved: Readonly<Record<string, unknown>>) => saved['beh.framing'] === 'bust';
const full = (saved: Readonly<Record<string, unknown>>) => !bust(saved);

export const SHOWN_WHEN: Readonly<Record<string, (saved: Readonly<Record<string, unknown>>) => boolean>> = {
  'rnd.yaw': full,
  'rnd.pitch': full,
  'rnd.zoom': full,
  'rnd.sway': full,
  'rnd.closeup': full,
  'rnd.bustYaw': bust,
  'rnd.bustPitch': bust,
  'rnd.bustDistance': bust,
  'rnd.bustFov': bust,
  'rnd.bustHead': bust,
  'rnd.bustSize': bust,
  'rnd.bustRise': bust,
  'rnd.bustCover': bust,
  'rnd.bustEdge': bust,
};

const firstOff = (...ids: string[]) => (saved: Readonly<Record<string, unknown>>) => ids.find((id) => saved[id] === false) ?? false;

/** Drawn but taking no change while this holds; a string is the row to turn on first. 半身 always stays in place; the enhanced physics
 *  needs 头发与衣物物理模拟, and 衣物轻盈度 both. */
export const OFF_WHEN: Readonly<Record<string, (saved: Readonly<Record<string, unknown>>) => boolean | string>> = {
  'beh.stay': bust,
  'beh.importedPhysics': firstOff('beh.physics'),
  'beh.clothLightness': firstOff('beh.physics', 'beh.importedPhysics'),
  'beh.stepsVolume': firstOff('beh.steps'),
  'beh.stepsGround': firstOff('beh.steps'),
};

const DESC_ROWS = ['beh.sit', 'beh.push', 'beh.lean', 'beh.mouse', 'beh.inertia', 'beh.importedPhysics', 'beh.clothLightness', 'beh.steps', 'beh.stepsVolume', 'beh.stepsGround', 'beh.mood', 'avatar_click', 'rnd.sway', 'rnd.bustEdge', 'rnd.bustCover', 'rnd.scale', 'rnd.detail', 'rnd.texLimit', 'rnd.lights', 'rnd.selfShadow', 'rnd.bloom', 'rnd.particles', 'rnd.quality', 'rnd.aa', 'rnd.texture', 'rnd.sharpen'] as const;

export const rowDesc = (id: string): string | undefined =>
  (DESC_ROWS as readonly string[]).includes(id) ? i18next.t(`character:rowDesc.${id as (typeof DESC_ROWS)[number]}`) : undefined;

const TIP_ROWS = ['beh.importedPhysics', 'rnd.quality', 'rnd.detail', 'rnd.texLimit', 'rnd.scale', 'rnd.aa', 'rnd.texture'] as const;

export const rowTip = (id: string): string | undefined =>
  (TIP_ROWS as readonly string[]).includes(id) ? i18next.t(`character:rowTip.${id as (typeof TIP_ROWS)[number]}`) : undefined;
