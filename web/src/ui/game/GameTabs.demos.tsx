import type { GameTabsProps } from './GameTabs';

export const GameTabsDemos: Array<{ name: string; props: GameTabsProps }> = [
  {
    name: 'kit',
    props: {
      label: '资料页签',
      value: 'file',
      size: 'lg',
      tabs: [
        { id: 'set', label: '设定', icon: 'user' },
        { id: 'file', label: '档案', icon: 'file' },
        { id: 'voice', label: '语音记录', icon: 'voice' },
      ],
    },
  },
  {
    name: 'char',
    props: {
      label: '外观页签',
      value: 'fit',
      tabs: [
        { id: 'fit', label: '服装', icon: 'backpack_icon' },
        { id: 'layer', label: '分层', icon: 'icon_hide' },
        { id: 'mod', label: '模组开关', icon: 'ui_main_menu_option_btn' },
      ],
    },
  },
  {
    name: 'motion-changed',
    props: {
      label: '动作页签',
      value: 'motions',
      tabs: [
        { id: 'motions', label: '动作库', icon: 'icon_profile_barbell' },
        { id: 'chain', label: '编排', icon: 'hub', changed: true },
        { id: 'generate', label: '生成', icon: 'bolt', dormant: '动作生成关着：在设置里打开' },
        { id: 'import', label: '导入', icon: 'plus', count: 9 },
      ],
    },
  },
];
