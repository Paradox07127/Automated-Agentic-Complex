import { Btn } from '../Btn';
import type { SelPlateProps } from './SelPlate';

export const SelPlateDemos: Array<{ name: string; props: SelPlateProps }> = [
  {
    name: 'imported',
    props: {
      title: '夏装',
      sub: '导入的外观模组 │ 6 个开关 │ 10.12 导入',
      source: 'imported',
      actions: (
        <>
          <Btn size="sm" tail="chev">
            模组开关
          </Btn>
          <Btn size="sm">删除…</Btn>
        </>
      ),
    },
  },
  { name: 'own', props: { title: '日常', sub: '默认外观', source: 'own' } },
];
