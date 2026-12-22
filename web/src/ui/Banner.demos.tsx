import type { BannerProps } from './Banner';
import { Btn } from './Btn';

export const BannerDemos: Array<{ name: string; props: BannerProps }> = [
  { name: 'agentd', props: { severity: 'danger', title: '后台服务未运行', timer: '已断开 00:42', desc: '下面是 14:31 的数据', actions: <Btn variant="ghost" icon="refresh">重新连接</Btn> } },
  { name: 'warning', props: { severity: 'warning', title: 'AI 引擎未就绪', desc: 'codex 未登录，智能体任务会排队', actions: <Btn variant="ghost">重新检测</Btn> } },
  { name: 'pause', props: { severity: 'info', title: '观察暂停中', desc: '还剩 18 分 │ 14:50 恢复', actions: <Btn variant="ghost">现在恢复</Btn> } },
  { name: 'success', props: { severity: 'success', title: '已恢复连接', desc: '断开 42 秒，期间的事件已补齐' } },
  { name: 'neutral', props: { severity: 'neutral', title: '⟳ 待应用', desc: '2 项设置已保存，重启后台服务后生效', actions: <Btn variant="secondary">重启后台服务</Btn> } },
];
