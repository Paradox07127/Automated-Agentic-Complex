import type { FactCellsProps, FactNameProps, FactPairsProps, FactTagsProps } from './Facts';

// The board's 总览 name card (祀) and a long name and value that have to give way.
export const FactNameDemos: Array<{ name: string; props: FactNameProps }> = [
  { name: 'kit', props: { name: '祀', code: 'JSSPSI' } },
  { name: 'long', props: { name: 'Endministrator', code: 'ENDMINISTRATOR' } },
];

export const FactTagsDemos: Array<{ name: string; props: FactTagsProps }> = [
  { name: 'kit', props: { items: [{ label: '在桌面上', on: true }, { label: '坐着待机' }] } },
];

export const FactPairsDemos: Array<{ name: string; props: FactPairsProps }> = [
  {
    name: 'kit',
    props: {
      items: [
        { key: '外观', value: '夏装' },
        { key: '声线', value: '中文·si' },
        { key: '版本', value: '1.2.105', num: true },
        { key: '占用', value: '411 MB', num: true },
      ],
    },
  },
];

export const FactCellsDemos: Array<{ name: string; props: FactCellsProps }> = [
  {
    name: 'kit',
    props: {
      items: [
        { label: '性别', value: '女' },
        { label: '生日', value: '9月15日' },
        { label: '种族', value: '未公开' },
        { label: '所属', value: '宏山科学院' },
      ],
    },
  },
  {
    name: 'long',
    props: {
      items: [
        { label: '性别', value: '女' },
        { label: '生日', value: '和管理员的一样' },
        { label: '种族', value: '萨卡兹' },
        { label: '所属', value: '罗德岛' },
      ],
    },
  },
];
