import type { RailCellProps } from './RailCell';

export const RailCellDemos: Array<{ name: string; props: RailCellProps }> = [
  { name: 'normal', props: { label: '外观', icon: 'backpack_icon' } },
  { name: 'current', props: { label: '动作', icon: 'icon_profile_barbell', current: true } },
  { name: 'mmd', props: { label: '设定', icon: 'icon_profile_record_2' } },
  { name: 'dormant', props: { label: '舞蹈', icon: 'icon_jump_btn_character', dormant: '已关闭：请在「功能」开启「舞蹈」' } },
];
