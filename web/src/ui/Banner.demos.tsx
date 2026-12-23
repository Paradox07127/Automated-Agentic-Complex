import type { BannerProps } from './Banner';
import { Btn } from './Btn';

export const BannerDemos: Array<{ name: string; props: BannerProps }> = [
  { name: 'warning', props: { severity: 'warning', title: 'AI 引擎未就绪', desc: 'codex 未登录，智能体任务会排队', actions: <Btn variant="ghost">重新检测</Btn> } },
  { name: 'pause', props: { severity: 'info', title: '观察暂停中', desc: '还剩 18 分 │ 14:50 恢复', actions: <Btn variant="ghost">现在恢复</Btn> } },
];
