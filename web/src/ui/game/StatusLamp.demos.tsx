import type { StatusLampProps } from './StatusLamp';

export const StatusLampDemos: Array<{ name: string; props: StatusLampProps }> = [
  { name: 'ok', props: { state: 'ok', label: '运行中' } },
  { name: 'running', props: { state: 'running' } },
  { name: 'waiting', props: { state: 'awaiting_approval' } },
  { name: 'warning', props: { state: 'warning', label: '响应慢' } },
  { name: 'failed', props: { state: 'broken' } },
  { name: 'idle', props: { state: 'idle', label: '未运行' } },
  { name: 'stopped', props: { state: 'stopped' } },
  { name: 'on-dark', props: { state: 'error', label: '没有响应', onDark: true } },
  { name: 'sm-ok', props: { state: 'ok', label: '已连接', size: 'sm' } },
  { name: 'sm-running', props: { state: 'running', size: 'sm' } },
  { name: 'sm-waiting', props: { state: 'awaiting_approval', size: 'sm' } },
  { name: 'sm-warning', props: { state: 'warning', label: '响应慢', size: 'sm' } },
  { name: 'sm-failed', props: { state: 'broken', label: '没有响应', size: 'sm' } },
  { name: 'sm-idle', props: { state: 'idle', label: '未开启', size: 'sm' } },
  { name: 'sm-stopped', props: { state: 'paused', size: 'sm' } },
  { name: 'wrap', props: { state: 'failed', label: '导入失败：文件里没有可用的动作轨道，换一个从 MMD 导出的 VMD 再试', wrap: true } },
  { name: 'sm-wrap', props: { state: 'failed', label: '没有响应：后台在 30 秒内没有回话，到诊断页查看后台日志', size: 'sm', wrap: true } },
];
