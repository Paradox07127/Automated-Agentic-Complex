import { Pill } from '../Pill';
import { Switch } from '../Switch';
import { GameSeg } from './GameSeg';
import { Stepper } from './Stepper';
import type { DarkRowProps } from './DarkRow';

const SHOWN = [
  { value: 'on', label: '显示' },
  { value: 'off', label: '隐藏' },
];
const LENGTH = [
  { value: 'short', label: '短' },
  { value: 'mid', label: '中' },
  { value: 'long', label: '长' },
];

export const DarkRowDemos: Array<{ name: string; props: DarkRowProps }> = [
  {
    name: 'play',
    props: {
      title: '开口说话',
      sub: '说话时',
      onPress: () => undefined,
      end: <Switch size="sm" checked label="开口说话" />,
    },
  },
  { name: 'selected', props: { title: '点头附和', sub: '批准之后', selected: true, onPress: () => undefined } },
  { name: 'missing', props: { title: '思考', sub: '缺 think_02', mark: 'missing', onPress: () => undefined } },
  { name: 'auto', props: { title: '站立待机', sub: '空闲', mark: 'auto' } },
  { name: 'changed', props: { title: '裙摆', mark: 'changed', end: <Stepper label="裙摆" value="short" defaultValue="long" options={LENGTH} /> } },
  { name: 'hollow', props: { title: '夏装', sub: '导入的外观', mark: 'hollow', onPress: () => undefined } },
  { name: 'warn', props: { title: '角色未运行', sub: '退避 8 秒后重试', mark: 'warn' } },
  { name: 'ok', props: { title: '已导入「挥手」', mark: 'ok' } },
  { name: 'custom-lead', props: { title: '外套', lead: '01', state: 'busy', end: <GameSeg label="外套" value="on" options={SHOWN} /> } },
  { name: 'compact', props: { title: '开口说话', sub: '说话时', compact: true, onPress: () => undefined } },
  { name: 'new', props: { title: '要不要把构建脚本里的测试重跑一遍？', sub: '批准', mark: 'new', compact: true, onPress: () => undefined, end: '还有 2 项' } },
  { name: 'badge-new', props: { title: '喜欢喝冰美式，不加糖', sub: '昨天 21:40 记下', mark: 'hollow', badge: 'new', onPress: () => undefined } },
  { name: 'no-lead', props: { title: '开心', sub: 'smile_01', noLead: true, onPress: () => undefined } },
  { name: 'no-lead-selected', props: { title: '开心', sub: 'smile_01', noLead: true, selected: true, onPress: () => undefined } },
  {
    name: 'tags',
    props: {
      title: '极乐净土',
      sub: '3:42，导入于 2026-11-02 的一段很长很长的说明文字',
      tags: (
        <>
          <Pill tone="info">MOD</Pill>
          <Pill>副歌</Pill>
        </>
      ),
      onPress: () => undefined,
    },
  },
  // The board's kit cell (深色行和键值行) and the character panel's lists, same words and state.
  { name: 'kit', props: { title: '早安', sub: '早上好。今天的日程我已经理过一遍了。', onPress: () => undefined } },
  { name: 'kit-on', props: { title: '被点击', sub: '嗯？有事找我的话，直接说就好。', selected: true, onPress: () => undefined } },
  { name: 'voice', props: { kind: 'voice', title: '早安', sub: '早上好。今天的日程我已经过一遍了。', label: '已缓存', onPress: () => undefined } },
  { name: 'voice-on', props: { kind: 'voice', title: '被点击', sub: '嗯？有事找我的话，直接说就好。', label: '已缓存', selected: true, onPress: () => undefined } },
  { name: 'motion-on', props: { kind: 'motion', title: '伸懒腰', tag: <Pill>自带</Pill>, meta: '待机', len: '4.0 s', selected: true, onPress: () => undefined } },
  { name: 'motion', props: { kind: 'motion', title: '元气招手', tag: <Pill tone="info">导入</Pill>, meta: '反应', chips: [{ label: '表情' }, { label: '相机' }], len: '2.8 s', onPress: () => undefined } },
  { name: 'dance-queued', props: { kind: 'dance', title: '晴天小调', chips: [{ label: '镜头' }, { label: '音乐' }, { label: '口型' }], len: '2:58', queue: 1, selected: true, onPress: () => undefined } },
  { name: 'dance-add-off', props: { kind: 'dance', title: '回旋木马', chips: [{ label: '音乐' }], len: '4:10', onAdd: () => undefined, addLabel: '加进演出列表', addDisabled: true, addDisabledReason: '角色没在桌面上，回到桌面后才能排演出列表', onPress: () => undefined } },
  { name: 'dance', props: { kind: 'dance', title: '夏日祭', chips: [{ label: '镜头' }, { label: '缺少音乐', off: true }], len: '1:55', onAdd: () => undefined, addLabel: '加进演出列表', onPress: () => undefined } },
  { name: 'sub-first',props: { title: '要不要把构建脚本里的测试重跑一遍？', sub: '批准', mark: 'new', compact: true, subFirst: true, onPress: () => undefined } },
];
