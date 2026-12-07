import type { GameTab, GameTabsProps } from './GameTabs';

const LOOK: GameTab[] = [
  { id: 'look', label: '外观', icon: 'look', micro: 'OUTFIT' },
  { id: 'show', label: '显示', icon: 'eye', micro: 'LAYERS' },
  { id: 'mod', label: '模组设置', icon: 'tune', micro: 'MOD CFG', count: 9 },
  { id: 'import', label: '导入', icon: 'plus', micro: 'IMPORT' },
];

export const GameTabsDemos: Array<{ name: string; props: GameTabsProps }> = [
  { name: 'look', props: { label: '外观页签', value: 'mod', tabs: LOOK, tail: 'Agentic Complex / Appearance' } },
  {
    name: 'motion-changed',
    props: {
      label: '动作页签',
      value: 'motions',
      tail: 'Agentic Complex / Motion',
      tabs: [
        { id: 'motions', label: '动作表', icon: 'play', micro: 'MOTIONS' },
        { id: 'chain', label: '编排', icon: 'hub', micro: 'CHAIN', changed: true },
        { id: 'import', label: '导入', icon: 'plus', micro: 'IMPORT' },
      ],
    },
  },
];
