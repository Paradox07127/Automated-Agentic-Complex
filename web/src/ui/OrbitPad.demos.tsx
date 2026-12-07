import type { OrbitPadProps } from './OrbitPad';

export const OrbitPadDemos: Array<{ name: string; props: OrbitPadProps }> = [
  {
    name: 'stops',
    props: {
      label: '主光方向',
      x: { label: '水平', value: 15, min: -15, max: 15, stops: [-15, 0, 15], defaultValue: 0, format: (v) => `${v}°` },
      y: { label: '俯仰', value: 0, min: -10, max: 10, stops: [-10, 0, 10], defaultValue: 0, format: (v) => `${v}°` },
      onChange: () => {},
    },
  },
  {
    name: 'continuous',
    props: {
      label: '主光方向',
      x: { label: '水平', value: -20, min: -45, max: 45, defaultValue: 0, format: (v) => `${v}°` },
      y: { label: '俯仰', value: 12, min: -30, max: 30, defaultValue: 0, format: (v) => `${v}°` },
      onChange: () => {},
    },
  },
  {
    name: 'disabled',
    props: {
      label: '主光方向',
      x: { label: '水平', value: 0, min: -15, max: 15, defaultValue: 0 },
      y: { label: '俯仰', value: 0, min: -10, max: 10, defaultValue: 0 },
      disabled: true,
      onChange: () => {},
    },
  },
];
