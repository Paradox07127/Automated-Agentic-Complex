import { Btn } from '../Btn';
import type { PanelSecProps } from './PanelSec';

export const PanelSecDemos: Array<{ name: string; props: PanelSecProps }> = [
  {
    name: 'wardrobe',
    props: {
      title: '角色的衣柜',
      count: '4 套',
      children: (
        <Btn size="sm" icon="plus">
          导入外观模组…
        </Btn>
      ),
    },
  },
  { name: 'plain', props: { title: '夏装的分层' } },
];
