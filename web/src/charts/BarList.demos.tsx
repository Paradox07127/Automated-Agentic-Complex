import type { BarListProps } from './BarList';

export const BarListDemos: Array<{ name: string; props: BarListProps }> = [
  { name: 'usage', props: { label: '今日调用', rows: [{ key: 'mouth', label: '对话回复', value: 840, readout: '840 k' }, { key: 'agent', label: '角色运行', value: 250, readout: '250 k' }, { key: 'obs', label: '观察摘要', value: 100, readout: '100 k' }, { key: 'dec', label: '动作决策', value: 50, readout: '50 k' }] } },
  { name: 'tools', props: { label: '工具耗时', top: 6, series: 's1', selected: 'write', onPick: () => undefined, rows: [{ key: 'bash', label: 'Bash', value: 41, readout: '41 s │ 3 次' }, { key: 'write', label: 'Write', value: 6, readout: '6 s │ 2 次' }, { key: 'read', label: 'Read', value: 9, readout: '9 s │ 4 次' }] } },
  { name: 'emph', props: { label: '今日调用', emph: 'agent', rows: [{ key: 'mouth', label: '对话回复', value: 840, readout: '840 k' }, { key: 'agent', label: '角色运行', value: 250, readout: '250 k' }, { key: 'obs', label: '观察摘要', value: 100, readout: '100 k' }] } },
  { name: 'zero', props: { label: '今日调用', rows: [{ key: 'a', label: '对话回复', value: 0, readout: '0' }, { key: 'b', label: '角色运行', value: 0, readout: '0' }] } },
  { name: 'many', props: { label: '应用前台时长', top: 4, series: 's1', otherReadout: (m) => `${m} m`, rows: [{ key: 'xc', label: 'Xcode', value: 102, readout: '1 h 42 m' }, { key: 'sf', label: 'Safari', value: 75, readout: '1 h 15 m' }, { key: 'te', label: 'Terminal', value: 48, readout: '48 m' }, { key: 'sl', label: 'Slack', value: 22, readout: '22 m' }, { key: 'mu', label: 'Music', value: 9, readout: '9 m' }, { key: 'pr', label: 'Preview', value: 4, readout: '4 m' }] } },
];
