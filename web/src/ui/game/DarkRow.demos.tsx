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
      end: <Switch size="compact" checked label="开口说话" />,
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
  { name: 'sub-first',props: { title: '要不要把构建脚本里的测试重跑一遍？', sub: '批准', mark: 'new', compact: true, subFirst: true, onPress: () => undefined } },
];
