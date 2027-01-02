// 行的位置表。不在 schema 里的 id 不显示；没排位的行按 settings.json 的 page 排在该分区末尾。

import { SETTINGS } from '../../../../protocol/settings/settings.generated.mts';
import i18next, { tKey } from '../../i18n';

export type CharTab = 'behavior' | 'desktop' | 'render';

type SectionId =
  | 'behavior/touch' | 'behavior/show' | 'behavior/sound'
  | 'desktop/common' | 'desktop/overlay'
  | 'render/quality' | 'render/effects' | 'render/light' | 'render/camera' | 'render/weather';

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
  section('behavior', 'behavior/touch', ['avatar_click', 'beh.touch', 'beh.pinch', 'beh.greet', 'beh.mouse']),
  section('behavior', 'behavior/show', ['beh.moods', 'beh.watch', 'beh.inertia', 'beh.physics', 'beh.wind', 'beh.importedPhysics', 'beh.clothLightness', 'beh.mmdSwing', 'beh.face', 'beh.faceLife', 'beh.fanStickers'], 'behavior/expression'),
  section('behavior', 'behavior/sound', ['soundOutput', 'beh.steps', 'beh.stepsVolume', 'beh.stepsGround', 'cardSounds', 'cardMusic', 'cardVolume', 'waterVolume']),
  section('desktop', 'desktop/common', ['beh.stay', 'beh.framing', 'beh.depth', 'beh.window', 'capHide']),
  section('desktop', 'desktop/overlay', ['beh.rail', 'beh.mood', 'beh.visitor', 'beh.bubble', 'beh.bubbleOpacity', 'beh.hint', 'beh.danceBar', 'switchTitle'], 'desktop/overlays'),
  section('render', 'render/quality', ['rnd.quality', 'rnd.fps', 'rnd.batt', 'rnd.scale', 'rnd.autoScale', 'rnd.aa', 'rnd.detail', 'rnd.texLimit', 'rnd.bloom', 'rnd.particles', 'rnd.ground',
    'rnd.shadow', 'rnd.texture', 'rnd.sharpen']),
  section('render', 'render/effects', ['rnd.line', 'rnd.lineWidth', 'rnd.outline', 'rnd.highlight', 'rnd.eyeHighlight', 'rnd.rim', 'rnd.rimShadow', 'rnd.lights', 'rnd.shadeColor', 'rnd.shade', 'rnd.selfShadow', 'rnd.faceShadow', 'rnd.footShade', 'rnd.grading', 'rnd.emission', 'rnd.glow', 'rnd.materialEffects', 'rnd.filter']),
  section('render', 'render/light', ['rnd.lightYaw', 'rnd.lightPitch', 'rnd.lightStrength', 'rnd.outfield', 'rnd.outfieldClock']),
  section('render', 'render/weather', ['rnd.weather']),
  section('render', 'render/camera', ['rnd.yaw', 'rnd.pitch', 'rnd.zoom', 'rnd.sway', 'rnd.closeup', 'rnd.bustYaw', 'rnd.bustPitch', 'rnd.bustDistance', 'rnd.bustWindow', 'rnd.bustScene', 'rnd.bustTurn', 'rnd.bustBody', 'rnd.bustReach',
    'rnd.bustDepth', 'rnd.bustHand', 'rnd.bustFov', 'rnd.bustHead', 'rnd.bustSize', 'rnd.bustRise', 'rnd.bustCover', 'rnd.bustEdge']),
];

export type Impact = 'gpu' | 'gpuSmall' | 'gpuParticles' | 'memory' | 'look';

/** The rows under a section's 自定义 heading, which 画质总档's presets write; a row with an impact is tagged with it. */
export const CUSTOM_ROWS: { section: SectionId; rows: Readonly<Record<string, Impact | null>> } = {
  section: 'render/quality',
  rows: {
    'rnd.scale': 'gpu', 'rnd.autoScale': null, 'rnd.aa': 'gpu', 'rnd.detail': 'gpuSmall', 'rnd.texLimit': 'memory', 'rnd.bloom': 'gpuSmall', 'rnd.particles': 'gpuParticles', 'rnd.ground': 'memory',
    'rnd.shadow': 'look', 'rnd.texture': null, 'rnd.sharpen': null,
  },
};

/** What a model drawn with the app's own shaders (`drawnPlain`) has none of: these take no change while she shows one. */
export const NOT_PLAIN: ReadonlySet<string> = new Set(['rnd.lineWidth', 'rnd.highlight', 'rnd.eyeHighlight', 'rnd.emission', 'rnd.materialEffects', 'rnd.rim', 'rnd.rimShadow', 'rnd.lights', 'rnd.shadeColor', 'rnd.shade', 'rnd.selfShadow', 'rnd.faceShadow', 'rnd.footShade', 'rnd.grading', 'rnd.glow', 'rnd.bloom', 'rnd.outfield', 'rnd.outfieldClock', 'rnd.weather', 'rnd.particles', 'rnd.detail']);

/** What an app without the game's art has none of. */
export const PICTURE_ROWS: ReadonlySet<string> = new Set(['rnd.outfield', 'rnd.outfieldClock', 'rnd.filter', 'waterVolume']);

/** Shut in their section's 更多 until opened, or until search or a link lands on one. */
export const MORE_ROWS: ReadonlySet<string> = new Set(['rnd.bustDepth', 'rnd.bustHand', 'rnd.bustFov', 'rnd.bustHead', 'rnd.bustSize', 'rnd.bustRise', 'rnd.bustCover', 'rnd.bustEdge']);

/** Rows drawn as one direction ball (`yaw` across, `pitch` up); `text` names its title and line under `character:rows`. 主光方向, and 镜头角度 for each framing. */
export interface Pad { yaw: string; pitch: string; text: 'light' | 'camera' }
export const PADS: readonly Pad[] = [{ yaw: 'rnd.lightYaw', pitch: 'rnd.lightPitch', text: 'light' }, { yaw: 'rnd.yaw', pitch: 'rnd.pitch', text: 'camera' }, { yaw: 'rnd.bustYaw', pitch: 'rnd.bustPitch', text: 'camera' }];

const bust = (saved: Readonly<Record<string, unknown>>) => saved['beh.framing'] === 'bust';
const full = (saved: Readonly<Record<string, unknown>>) => !bust(saved);

export const SHOWN_WHEN: Readonly<Record<string, (saved: Readonly<Record<string, unknown>>) => boolean>> = {
  'look-ground': full,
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
  'rnd.bustWindow': bust,
  'rnd.bustScene': bust,
  'rnd.bustDepth': bust,
  'rnd.bustTurn': bust,
  'rnd.bustBody': bust,
  'rnd.bustReach': bust,
  'rnd.bustHand': bust,
};

const firstOff = (...ids: string[]) => (saved: Readonly<Record<string, unknown>>) => ids.find((id) => saved[id] === false) ?? false;
const outfield = (saved: Readonly<Record<string, unknown>>) => saved['rnd.outfield'] === true && 'rnd.outfield';

/** Drawn but taking no change while this gives a row: the one to turn on or off first, or to set to something else. 半身 always stays in place; the enhanced physics
 *  and 自带物理的晃动幅度 need 头发与衣物物理模拟, and 衣物轻盈度 both. */
export const OFF_WHEN: Readonly<Record<string, (saved: Readonly<Record<string, unknown>>) => string | false>> = {
  'beh.stay': (saved) => bust(saved) && 'beh.framing',
  'beh.depth': (saved) => bust(saved) && 'beh.framing',
  'rnd.lineWidth': firstOff('rnd.line'),
  // The rim lights are among the extra lights, and the outfield light has neither them nor a colour in the shade.
  'rnd.rim': (saved) => outfield(saved) || firstOff('rnd.lights')(saved),
  'rnd.rimShadow': (saved) => outfield(saved) || (saved['rnd.lights'] === false ? 'rnd.lights' : saved['rnd.rim'] === 0 && 'rnd.rim'),
  'rnd.lights': outfield,
  'rnd.shadeColor': outfield,
  'rnd.outfieldClock': firstOff('rnd.outfield'),
  'rnd.glow': firstOff('rnd.bloom'),
  'rnd.scale': (saved) => saved['rnd.aa'] === 'ssaa' && 'rnd.aa',
  // Nothing is left between it and the least the renderers go down to (HC_AUTO_SCALE_FLOOR).
  'rnd.autoScale': (saved) => saved['rnd.aa'] !== 'ssaa' && Number(saved['rnd.scale']) < 0.65 && 'rnd.scale',
  'beh.wind': firstOff('beh.physics'),
  'beh.importedPhysics': firstOff('beh.physics'),
  'beh.clothLightness': firstOff('beh.physics', 'beh.importedPhysics'),
  'beh.mmdSwing': firstOff('beh.physics'),
  'rnd.bustScene': firstOff('rnd.bustWindow'),
  'rnd.bustDepth': firstOff('rnd.bustWindow'),
  'rnd.bustTurn': firstOff('rnd.bustWindow'),
  'rnd.bustBody': firstOff('rnd.bustWindow'),
  'rnd.bustReach': firstOff('rnd.bustWindow'),
  'rnd.bustHand': firstOff('rnd.bustWindow', 'rnd.bustReach'),
  // A window has its own frame below.
  'rnd.bustEdge': (saved) => bust(saved) && saved['rnd.bustWindow'] === true && 'rnd.bustWindow',
  'beh.stepsVolume': firstOff('beh.steps'),
  'beh.stepsGround': firstOff('beh.steps'),
  'cardVolume': (saved) => saved.cardSounds === false && saved.cardMusic !== true && 'cardSounds',
};

const textOf = (table: 'rowDesc' | 'rowTip') => (id: string): string | undefined =>
  i18next.exists(`character:${table}.${id}`) ? tKey(`character:${table}.${id}`) : undefined;

export const rowDesc = textOf('rowDesc');
export const rowTip = textOf('rowTip');
