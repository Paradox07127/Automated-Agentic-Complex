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
  {
    name: 'two-lines',
    props: {
      label: '动作',
      hint: <Kbd variant="bar" hud items={[{ keys: ['Esc'], label: '返回' }, { keys: ['⌘', 'A'], label: '全选' }, { keys: ['⏎'], label: '应用' }]} />,
      actions: (
        <>
          {['导出所选', '移到分组', '设为默认', '恢复默认', '从角色包里删除'].map((l) => (
            <Btn key={l} variant="secondary" size="sm">
              {l}
            </Btn>
          ))}
          <Btn variant="primary" size="sm">
            应用到桌面角色
          </Btn>
        </>
      ),
    },
  },
  { name: 'hint-only',props: { label: '设置', hint: '指向一行，这里显示它的说明' } },
];
