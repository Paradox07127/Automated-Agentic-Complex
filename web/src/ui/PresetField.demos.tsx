import type { PresetFieldProps } from './PresetField';

const DND = [
  { value: '30', label: '30 分钟' },
  { value: '60', label: '1 小时' },
  { value: 'morning', label: '到明早 7 点' },
];

export const PresetFieldDemos: Array<{ name: string; props: PresetFieldProps }> = [
  { name: 'preset', props: { label: '免打扰时长', presets: DND, value: '60', min: 1, max: 1440, int: true, unit: '分钟' } },
  { name: 'custom', props: { label: '免打扰时长', presets: DND, value: 95, min: 1, max: 1440, int: true, unit: '分钟' } },
];
