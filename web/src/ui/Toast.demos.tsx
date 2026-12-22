import type { ToastProps } from './Toast';

export const ToastDemos: Array<{ name: string; props: ToastProps }> = [
  { name: 'normal', props: { message: '已停止「汇总 10 月开销表」', action: { label: '重新派发' } } },
  // The board's HUD strip (提示条).
  { name: 'kit', props: { message: '已复制到剪贴板' } },
  { name: 'success', props: { message: '已批准 2 张 │ 同一会话', severity: 'success' } },
  { name: 'warning', props: { message: '只能用鼠标点击危险批准', severity: 'warning' } },
  { name: 'error', props: { message: '重新派发失败：AI 引擎未就绪', severity: 'danger', persistent: true, action: { label: '看出错' } } },
  { name: 'system', props: { message: '已恢复连接', kind: 'system', severity: 'success', icon: 'ok' } },
];
