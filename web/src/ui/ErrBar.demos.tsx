import { Btn } from './Btn';
import type { ErrBarProps } from './ErrBar';

export const ErrBarDemos: Array<{ name: string; props: ErrBarProps }> = [
  { name: 'default', props: { message: '步骤接口不可用', staleAt: new Date(2026, 9, 29, 14, 31).getTime(), onRetry: () => {} } },
  { name: 'warning', props: { message: 'AI 引擎未就绪：codex 未登录', tone: 'warning', extra: <Btn size="sm" variant="ghost">前往设置</Btn> } },
  { name: 'plain', props: { message: '读取记忆失败：数据库被占用' } },
  {
    name: 'detail',
    props: {
      message: '步骤接口不可用',
      detail: 'agentd 返回 502，已自动重试 3 次',
      actions: (
        <>
          <Btn size="sm" variant="ghost">查看日志</Btn>
          <Btn size="sm" variant="ghost">复制错误</Btn>
        </>
      ),
    },
  },
];
