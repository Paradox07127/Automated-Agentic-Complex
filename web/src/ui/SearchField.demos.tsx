import type { SearchFieldProps } from './SearchField';

export const SearchFieldDemos: Array<{ name: string; props: SearchFieldProps }> = [
  { name: 'empty', props: { value: '', label: '搜索记忆', placeholder: '搜索文本、来源、种类 ⌘F' } },
  { name: 'filled', props: { value: '周报', label: '搜索记忆', placeholder: '搜索文本、来源、种类 ⌘F' } },
  { name: 'shortcut', props: { value: '', label: '搜索记忆', placeholder: '搜索文本、来源、种类', shortcut: '⌘F' } },
  { name: 'max-length', props: { value: '周报', label: '搜索记忆', placeholder: '最多 20 字', maxLength: 20 } },
];
