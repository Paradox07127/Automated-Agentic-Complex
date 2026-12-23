import type { OrbitPadProps } from './OrbitPad';

export const OrbitPadDemos: Array<{ name: string; props: OrbitPadProps }> = [
  {
    name: 'continuous',
    props: {
      label: '主光方向',
      x: { label: '水平', value: -20, min: -45, max: 45, step: 5, defaultValue: 0, format: (v) => `${v}°` },
      y: { label: '俯仰', value: 12, min: -30, max: 30, step: 5, defaultValue: 0, format: (v) => `${v}°` },
      onChange: () => {},
    },
  },
];
