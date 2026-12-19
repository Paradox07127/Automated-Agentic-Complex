import type { TextAreaProps } from './TextArea';

export const TextAreaDemos: Array<{ name: string; props: TextAreaProps }> = [
  { name: 'empty', props: { label: '要求', value: '', placeholder: '要做什么，做到什么程度？' } },
  { name: 'filled', props: { label: '内容', value: '周五下午不开会。\n周报在周一上午发。', maxLength: 500 } },
  { name: 'auto-grow', props: { label: '消息', value: '', placeholder: '对管理员说…', autoGrow: true, maxRows: 5 } },
  { name: 'auto-grow-long', props: { label: '消息', value: '第一行\n第二行\n第三行\n第四行\n第五行\n第六行，超出五行后在框内滚动', autoGrow: true, maxRows: 5 } },
  { name: 'disabled', props: { label: '指令', value: '', placeholder: '交给后台作业执行的说明', disabled: true, disabledReason: '该任务正在运行，停止后方可修改' } },
  { name: 'invalid', props: { label: '要求', value: '', invalid: true, error: '要求不能为空' } },
  { name: 'capsule', props: { label: '消息', value: '', placeholder: '对管理员说…', autoGrow: true, maxRows: 5, look: 'capsule' } },
  { name: 'capsule-long', props: { label: '试说一句', value: '今天的周报我已经整理好了，\n要现在读给你听吗？', autoGrow: true, maxRows: 5, look: 'capsule' } },
  { name: 'hud', props: { label: '对 角色 说的话', value: '', placeholder: '帮我查这个报错', rows: 1, hud: true } },
];
