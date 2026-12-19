import { Btn } from '../Btn';
import { Kbd } from '../Kbd';
import type { FootBarProps } from './FootBar';

export const FootBarDemos: Array<{ name: string; props: FootBarProps }> = [
  {
    name: 'actions',
    props: {
      label: '外观',
      hint: <Kbd variant="bar" hud items={[{ keys: ['Esc'], label: '返回' }, { keys: ['⏎'], label: '应用' }]} />,
      actions: (
        <>
          <Btn variant="secondary" size="sm">
            恢复默认
          </Btn>
          <Btn variant="primary" size="sm">
            应用
          </Btn>
        </>
      ),
    },
  },
  {
    name: 'long-hint',
    props: {
      label: '动作',
      hint: '已选 3 个动作：开口说话、点头附和、站立待机，删掉后角色包里的原文件不受影响',
      actions: (
        <Btn variant="danger" size="sm">
          删除
        </Btn>
      ),
    },
  },
  { name: 'hint-only', props: { label: '设置', hint: '指向一行，这里显示它的说明' } },
];
