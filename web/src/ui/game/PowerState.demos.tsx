import { Btn } from '../Btn';
import type { PowerStateProps, PowerMarkProps } from './PowerState';

export const PowerMarkDemos: Array<{ name: string; props: PowerMarkProps }> = [
  { name: 'unlinked', props: { state: 'unlinked', reason: '无响应' } },
  { name: 'off', props: { state: 'off' } },
  { name: 'off-compact', props: { state: 'off', compact: true } },
];

const THREAD = (
  <div style={{ display: 'grid', alignContent: 'start', gap: 12, height: 360, padding: 16, background: 'var(--ef-raised)' }}>
    <p>帮我整理这周的提交，出一份周报。</p>
    <p>好，我先看这周的提交记录，再按目录归到项目里。</p>
    <p>按项目分组，不要按日期。</p>
  </div>
);

const INPUT = (
  <div style={{ display: 'flex', gap: 8, alignItems: 'center', padding: 8, background: 'var(--ef-raised)' }}>
    <span style={{ flex: 1, padding: '10px 16px', borderRadius: 21, background: 'var(--ef-field)', color: 'var(--ef-paper-text-2)' }}>输入消息…</span>
    <Btn variant="secondary">发送</Btn>
  </div>
);

export const PowerStateDemos: Array<{ name: string; props: PowerStateProps }> = [
  {
    name: 'off-page',
    props: { state: 'off', mode: 'page', title: 'AI 对话', reason: '设置 › 内核 里关掉了「AI 对话」，角色不回消息，也不记新的对话。', action: { label: '前往设置打开', onClick: () => {} }, children: THREAD },
  },
  {
    name: 'unlinked-page',
    props: { state: 'unlinked', mode: 'page', title: '模型账号', reason: '没有可用的模型：登录 Claude Code 或 Codex，或在设置里给 pi 填一个 API key。', action: { label: '前往设置连接', onClick: () => {} }, children: THREAD },
  },
  {
    name: 'off-block',
    props: { state: 'off', mode: 'block', title: '屏幕识读', reason: '隐私设置里关着，不能附加截图', action: { label: '前往设置打开', onClick: () => {} }, children: INPUT },
  },
  {
    name: 'unlinked-block',
    props: {
      state: 'unlinked',
      mode: 'block',
      title: '没有可用的模型',
      reason: '登录 Claude Code 或 Codex，或在设置里给 pi 填一个 API key',
      action: { label: '前往设置连接', onClick: () => {} },
      more: <Btn size="sm" variant="ghost" icon="refresh">重新检测</Btn>,
      children: INPUT,
    },
  },
  {
    name: 'unlinked-block-hud',
    props: {
      state: 'unlinked',
      mode: 'block',
      hud: true,
      title: '后台没有响应',
      reason: '角色听不到你，也不会回消息',
      action: { label: '重启后台', onClick: () => {} },
      children: INPUT,
    },
  },
];
