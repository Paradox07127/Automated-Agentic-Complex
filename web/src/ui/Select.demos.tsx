import type { SelectProps } from './Select';

const PROACTIVE = [
  { value: '安静', label: '安静' },
  { value: '适中', label: '适中' },
  { value: '活跃', label: '活跃', risky: true },
];

const QUALITY = [
  { value: 'low', label: '低' },
  { value: 'mid', label: '中' },
  { value: 'high', label: '高（默认）' },
];

export const SelectDemos: Array<{ name: string; props: SelectProps }> = [
  { name: 'row', props: { label: '画质总档', value: 'high', options: QUALITY } },
  { name: 'row-wide', props: { label: '界面主题', value: 'system', width: 220, options: [{ value: 'system', label: '跟随系统' }, { value: 'light', label: '浅色' }, { value: 'dark', label: '深色' }] } },
  { name: 'closed', props: { label: '主动程度', value: '适中', options: PROACTIVE } },
  { name: 'open', props: { label: '主动程度', value: '适中', open: true, options: PROACTIVE } },
  { name: 'prefix', props: { label: '排序方式', prefix: '排序', value: 'new', width: 160, options: [{ value: 'new', label: '最新' }, { value: 'old', label: '最早' }] } },
  { name: 'dark', props: { look: 'dark', label: '换一张图', value: 'idle', options: [{ value: 'idle', label: '日常待机' }, { value: 'talk', label: '对话' }] } },
  { name: 'disabled', props: { label: '主动程度', value: '安静', disabled: true, options: PROACTIVE } },
  {
    name: 'long',
    props: {
      label: '模型',
      value: 'm3',
      width: 200,
      open: true,
      options: ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7', 'm8', 'm9'].map((v, i) => ({ value: v, label: `本地模型 ${i + 1}` })),
    },
  },
];
