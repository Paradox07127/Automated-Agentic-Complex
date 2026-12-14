import type { BtnProps } from './Btn';

export const BtnDemos: Array<{ name: string; props: BtnProps }> = [
  { name: 'primary', props: { variant: 'primary', children: '派发任务' } },
  { name: 'primary-kbd', props: { variant: 'primary', size: 'lg', children: '批准', kbd: '⏎' } },
  { name: 'secondary', props: { variant: 'secondary', children: '查看诊断' } },
  { name: 'secondary-kbd', props: { variant: 'secondary', children: '拒绝', kbd: 'esc' } },
  { name: 'ghost', props: { variant: 'ghost', icon: 'plus', children: '新建' } },
  { name: 'danger', props: { variant: 'danger', children: '批准（只能点击）', mouseOnly: true } },
  { name: 'danger-del', props: { variant: 'danger', tail: 'del', children: '删除' } },
  { name: 'text', props: { variant: 'text', children: '前往设置' } },
  { name: 'go', props: { go: true, children: '打开配置文件' } },
  { name: 'dark', props: { variant: 'dark', icon: 'tune', go: true, children: '角色设定' } },
  { name: 'pressed', props: { variant: 'secondary', size: 'sm', pressed: true, children: '只看出错' } },
  { name: 'link', props: { variant: 'link', children: '恢复默认排除' } },
  { name: 'small', props: { variant: 'primary', size: 'sm', children: '确认' } },
  { name: 'small-tail', props: { variant: 'primary', size: 'sm', tail: 'look', children: '屏幕识读' } },
  { name: 'small-secondary', props: { variant: 'secondary', size: 'sm', icon: 'refresh', children: '重试' } },
  { name: 'small-dense', props: { variant: 'text', size: 'sm', dense: true, children: '移出' } },
  { name: 'disabled', props: { variant: 'secondary', children: '核验并完成', disabled: true, disabledReason: '还有 1 个任务没完成' } },
  { name: 'disabled-primary', props: { variant: 'primary', children: '保存', disabled: true, disabledReason: '没有改动' } },
  { name: 'loading', props: { variant: 'ghost', icon: 'refresh', children: '重新检测', loading: true } },
  { name: 'loading-primary', props: { variant: 'primary', children: '正在保存', loading: true } },
];
