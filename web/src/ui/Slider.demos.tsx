import type { SliderProps } from './Slider';

export const SliderDemos: Array<{ name: string; props: SliderProps }> = [
  { name: 'row', props: { label: '角色大小', value: 100, min: 38, max: 138, unit: '%' } },
  { name: 'scale', props: { label: '大小', value: 100, min: 50, max: 200, defaultValue: 100, unit: '%' } },
  { name: 'changed', props: { label: '音量', value: 35, min: 0, max: 100, defaultValue: 70, unit: '%' } },
  { name: 'free', props: { label: '缩放', value: 137, min: 50, max: 200, step: 5, defaultValue: 100, unit: '%' } },
  { name: 'disabled', props: { label: '透明度', value: 80, min: 0, max: 100, step: 5, unit: '%', disabled: true } },
];
