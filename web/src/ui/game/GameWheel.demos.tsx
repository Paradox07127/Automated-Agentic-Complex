import type { GameWheelItem, GameWheelCenter, GameWheelProps } from './GameWheel';

const noop = () => undefined;
const ITEMS: GameWheelItem[] = [
  { id: 'chat', label: '对话页', icon: 'file', desc: '主窗口打开对话' },
  { id: 'pending', label: '待处理', icon: 'bell', desc: '2 项待处理', count: 2 },
  { id: 'quiet', label: '免打扰', icon: 'moon', desc: '30 分钟里不主动说话' },
  { id: 'photo', label: '拍照', icon: 'eye', desc: '调光圈、对焦，拍透明背景的照片' },
  { id: 'home', label: '放回原位', icon: 'loc', desc: '角色和浮窗回到默认位置' },
  { id: 'roam', label: '自由活动', icon: 'sync', desc: '开着：角色会在屏幕上走动', on: true },
  { id: 'actions', label: '动作', icon: 'play', deeper: true },
  { id: 'char', label: '角色页', icon: 'user', desc: '换角色、外观、姿态、镜头' },
];
const CENTER: GameWheelCenter = { en: 'AGENTIC COMPLEX', name: '示例乙', desc: '待命' };
// 动作's level with 4 dances in her setlist, one playing, and 姿态's with the held pose and one she lacks.
const DANCES: (GameWheelItem | null)[] = [
  { id: 'd1', label: '极乐净土', icon: 'play', desc: '03:58' },
  { id: 'd2', label: '恋爱循环（完整版）', icon: 'play', desc: '04:12' },
  { id: 'd3', label: 'Lamb.', icon: 'play', desc: '03:31', on: true },
  { id: 'd4', label: 'ヒバナ', icon: 'play', desc: '03:20' },
  null,
  null,
  { id: 'poses', label: '姿态', icon: 'pin', deeper: true },
  { id: 'gift', label: '送礼物', icon: 'redeem', desc: '看角色收礼的动作' },
];
const POSES: GameWheelItem[] = [
  { id: 'auto', label: '自动', icon: 'refresh' },
  { id: 'stand', label: '站', icon: 'pin' },
  { id: 'akimbo', label: '叉腰', icon: 'pin' },
  { id: 'sit', label: '坐', icon: 'pin', on: true },
  { id: 'floor', label: '坐地', icon: 'pin' },
  { id: 'lie', label: '躺', icon: 'pin', off: '这个角色没有这个姿态的原作动作' },
];

export const GameWheelDemos: Array<{ name: string; props: GameWheelProps }> = [
  { name: 'idle', props: { items: ITEMS, center: CENTER, onRun: noop, onClose: noop } },
  {
    name: 'playing',
    props: { items: ITEMS.map((it) => (it.id === 'actions' ? { id: 'stop', label: '停止', icon: 'stop', desc: 'Lamb.', on: true } : it)), center: CENTER, onRun: noop, onClose: noop },
  },
  { name: 'actions', props: { items: DANCES, center: { en: '07', name: '动作', desc: '' }, level: 'actions', onRun: noop, onBack: noop, onClose: noop } },
  { name: 'poses', props: { items: POSES, center: { en: '07', name: '姿态', desc: '' }, level: 'poses', onRun: noop, onBack: noop, onClose: noop } },
];
