import type { FeatureIconProps } from './FeatureIcon';

export const FeatureIconDemos: Array<{ name: string; props: FeatureIconProps }> = [
  { name: 'node-lit', props: { name: 'sns_icon_chat', size: 24, tile: 'node', state: 'lit' } },
  { name: 'node-off', props: { name: 'icon_profile_voice', size: 34, tile: 'node', state: 'off' } },
  { name: 'node-lock', props: { name: 'btn_hubdata', size: 24, tile: 'node', state: 'lock' } },
  { name: 'big-off', props: { name: 'icon_mouseinfo', size: 38, tile: 'big', state: 'off' } },
];
