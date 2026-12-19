import type { FieldProps } from './Field';

export const FieldDemos: Array<{ name: string; props: FieldProps }> = [
  { name: 'empty', props: { label: '服务地址', value: '', placeholder: '例如 http://127.0.0.1:8080' } },
  { name: 'filled', props: { label: '标题', value: '每日代码变更小结' } },
  { name: 'sm', props: { label: '时间', value: '18:30', size: 'sm' } },
  { name: 'mono', props: { label: '模型', value: 'claude-opus-5-5', mono: true } },
  { name: 'prefix-suffix', props: { label: '超时', value: '30', prefix: '超时', suffix: '秒', maxLength: 4 } },
  { name: 'capsule', props: { label: '发消息', value: '', placeholder: '发消息', look: 'capsule' } },
  { name: 'capsule-sm', props: { label: '回复', value: '', placeholder: '回角色一句', size: 'sm', look: 'capsule' } },
  { name: 'capsule-sm-filled', props: { label: '动作名', value: '挥手打招呼', size: 'sm', look: 'capsule' } },
  { name: 'disabled', props: { label: '令牌', value: '', type: 'password', placeholder: '粘贴令牌', disabled: true, disabledReason: '后台服务未运行，开起来后才能改' } },
  { name: 'invalid', props: { label: '端口', value: '80a', invalid: true, error: '端口只能是 1 到 65535 的数字' } },
];
