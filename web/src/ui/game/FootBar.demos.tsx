import { Btn } from '../Btn';
import { InfoTip } from '../InfoTip';
import { GameSeg } from './GameSeg';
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
  {
    name: 'desk',
    props: {
      look: 'desk',
      label: '桌面播放',
      hint: (
        <>
          <span>桌面上</span>
          <GameSeg width={160} label="桌面上" value="center" options={[{ value: 'center', label: '全屏居中' }, { value: 'here', label: '原地' }]} onChange={() => undefined} />
          <InfoTip>跳舞期间角色只跳舞：视线跟随、转头、点击反应和角色自己的其它动作都暂停，跳完恢复</InfoTip>
        </>
      ),
      actions: (
        <Btn variant="primary" size="deck" tail="chev">
          桌面播放
        </Btn>
      ),
    },
  },
  { name: 'hint-only',props: { label: '设置', hint: '指向一行，这里显示它的说明' } },
  {
    name: 'veil',
    props: {
      look: 'veil',
      label: '首次设置',
      hint: '第 1 步，共 4 步',
      actions: (
        <Btn variant="primary" size="lg">
          下一步
        </Btn>
      ),
    },
  },
  {
    name: 'paper',
    props: {
      look: 'paper',
      label: '命令面板',
      hint: <Kbd variant="bar" paper items={[{ keys: ['↑', '↓'], label: '选择' }, { keys: ['↩'], label: '打开' }, { keys: ['ESC'], label: '关闭' }]} />,
    },
  },
];
