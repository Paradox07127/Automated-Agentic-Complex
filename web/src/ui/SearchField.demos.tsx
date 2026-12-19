import type { SearchFieldProps } from './SearchField';

export const SearchFieldDemos: Array<{ name: string; props: SearchFieldProps }> = [
  { name: 'empty', props: { value: '', label: '搜索记忆', placeholder: '搜索文本、来源、种类 ⌘F' } },
  { name: 'filled', props: { value: '周报', label: '搜索记忆', placeholder: '搜索文本、来源、种类 ⌘F' } },
  { name: 'shortcut', props: { value: '', label: '搜索记忆', placeholder: '搜索文本、来源、种类', shortcut: '⌘F' } },
  { name: 'capsule', props: { value: '', label: '搜索设置', placeholder: '搜索设置', look: 'capsule' } },
  { name: 'capsule-motion', props: { value: '', label: '搜索动作', placeholder: '搜索动作', look: 'capsule' } },
  { name: 'capsule-filled', props: { value: '帧率', label: '搜索设置', placeholder: '搜索设置', look: 'capsule' } },
  { name: 'max-length', props: { value: '周报', label: '搜索记忆', placeholder: '最多 20 字', maxLength: 20 } },
];
