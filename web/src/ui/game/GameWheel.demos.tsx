import type { GameWheelItem, GameWheelCenter, GameWheelProps } from './GameWheel';
const noop = () => undefined;
const ITEMS: (GameWheelItem | null)[] = [
  { id: 'chat', label: '对话页', icon: 'file', desc: '主窗口打开对话' },
  { id: 'pending', label: '待处理', icon: 'bell', desc: '2 项待处理', count: 2 },
  { id: 'quiet', label: '免打扰', icon: 'moon', desc: '30 分钟里不主动说话' },
  null,
  { id: 'home', label: '放回原位', icon: 'loc', desc: '角色和浮窗回到默认位置' },
  { id: 'view', label: '展示', icon: 'look', deeper: true },
  { id: 'actions', label: '动作', icon: 'play', deeper: true },
  { id: 'char', label: '角色页', icon: 'user', desc: '换角色、外观、姿态、镜头' },
];
const CENTER: GameWheelCenter = { en: 'AGENTIC COMPLEX', name: '示例乙', desc: '待命' };
// 展示's level in full framing, free roam on, 拍照 last.
const VIEW: GameWheelItem[] = [
  { id: 'framing', label: '半身', icon: 'user' },
  { id: 'adjustCamera', label: '调整镜头', icon: 'grid' },
  { id: 'roam', label: '自由活动', icon: 'sync', desc: '开着：角色会在屏幕上走动', on: true },
  { id: 'photo', label: '拍照', icon: 'eye', desc: '调光圈、对焦，拍透明背景的照片' },
];
// 动作's level with both motion plug-ins on, 舞蹈's with 4 dances, one playing, and 姿态's with the held pose and one she lacks.
const ACTIONS: GameWheelItem[] = [
  { id: 'dances', label: '舞蹈', icon: 'play', deeper: true },
  { id: 'playlist', label: '播放歌单', icon: 'radio', desc: '从头播放歌单' },
  { id: 'poses', label: '姿态', icon: 'pin', deeper: true },
  { id: 'gift', label: '送礼物', icon: 'redeem', desc: '看角色收礼的动作' },
  { id: 'goGenerate', label: '动作生成', icon: 'bolt', desc: '在角色页用一句话生成新动作' },
  { id: 'goMocap', label: '视频动捕', icon: 'eye', desc: '在 MMD 页从视频提取动作' },
];
const DANCES: (GameWheelItem | null)[] = [
  { id: 'd1', label: '极乐净土', icon: 'play', desc: '03:58' },
  { id: 'd2', label: '恋爱循环（完整版）', icon: 'play', desc: '04:12' },
  { id: 'd3', label: 'Lamb.', icon: 'play', desc: '03:31', on: true },
  { id: 'd4', label: 'ヒバナ', icon: 'play', desc: '03:20' },
  null,
  null,
  null,
  { id: 'goMmd', label: '打开 MMD 页', icon: 'ext', desc: '在角色页管理舞蹈与歌单' },
];
const POSES: GameWheelItem[] = [
  { id: 'auto', label: '自动', icon: 'refresh' },
  { id: 'stand', label: '站', icon: 'pin' },
  { id: 'akimbo', label: '叉腰', icon: 'pin' },
  { id: 'sit', label: '坐', icon: 'pin', on: true },
  { id: 'floor', label: '坐地', icon: 'pin' },
  { id: 'lie', label: '躺', icon: 'pin', off: '这个角色没有这个姿态的原作动作' },
];

// The desktop ring's first level as the board draws it.
const RING: GameWheelItem[] = [
  { id: 'actions', label: '动作', icon: 'play', deeper: true },
  { id: 'quiet', label: '免打扰', icon: 'moon', desc: '30 分钟里不主动说话' },
  { id: 'view', label: '展示', icon: 'look', deeper: true },
  { id: 'hide', label: '隐藏', icon: 'eye', desc: '先藏起来，再叫出来' },
  { id: 'place', label: '位置与大小', icon: 'tune', desc: '拖动、缩放、放回原位' },
  { id: 'chat', label: '打开对话', icon: 'file', desc: '主窗口打开对话' },
  { id: 'gift', label: '送礼物', icon: 'redeem', desc: '看角色收礼的动作' },
  { id: 'more', label: '更多功能', icon: 'grid', desc: '打开全部功能' },
];

export const GameWheelDemos: Array<{ name: string; props: GameWheelProps }> = [
  { name: 'ring', props: { items: RING, center: { en: 'AGENTIC COMPLEX', name: '祀', desc: '待命' }, label: '快捷轮盘', onRun: noop, onClose: noop } },
  { name: 'idle', props: { items: ITEMS, center: CENTER, label: '快捷轮盘', onRun: noop, onClose: noop } },
  {
    name: 'playing',
    props: { items: ITEMS.map((it) => (it?.id === 'actions' ? { id: 'stop', label: '停止', icon: 'stop', desc: 'Lamb.', on: true } : it)), center: CENTER, label: '快捷轮盘', onRun: noop, onClose: noop },
  },
  { name: 'view', props: { items: VIEW, center: { en: '06', name: '展示', desc: '' }, level: 'view', label: '快捷轮盘', onRun: noop, onBack: noop, onClose: noop } },
  { name: 'actions', props: { items: ACTIONS, center: { en: '07', name: '动作', desc: '' }, level: 'actions', label: '快捷轮盘', onRun: noop, onBack: noop, onClose: noop } },
  { name: 'dances', props: { items: DANCES, center: { en: '01', name: '舞蹈', desc: '' }, level: 'dances', label: '快捷轮盘', onRun: noop, onBack: noop, onClose: noop } },
  { name: 'poses', props: { items: POSES, center: { en: '03', name: '姿态', desc: '' }, level: 'poses', label: '快捷轮盘', onRun: noop, onBack: noop, onClose: noop } },
];
