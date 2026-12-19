import type { InputCapsuleProps } from './InputCapsule';

// The board's 快速输入 capsule and the comm float's input.
export const InputCapsuleDemos: Array<{ name: string; props: InputCapsuleProps }> = [
  { name: 'lg', props: { size: 'lg', value: '', onChange: () => {}, placeholder: '对角色说点什么', label: '对角色说的话', send: { label: '发送消息', disabled: true, onSend: () => {} } } },
  { name: 'sm', props: { size: 'sm', value: '', onChange: () => {}, placeholder: '回角色一句', label: '对角色说的话' } },
];
