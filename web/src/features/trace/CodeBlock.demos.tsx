import type { CodeBlockProps } from './CodeBlock';
import { LOG_LINES } from './RawFold.demos';

const LOG_TEXT = LOG_LINES.join('\n');
const LONG_TEXT = Array.from({ length: 4 }, () => LOG_TEXT).join('\n');

export const CodeBlockDemos: Array<{ name: string; props: CodeBlockProps }> = [
  { name: 'short', props: { code: LOG_TEXT, label: 'agentd 日志' } },
  { name: 'long', props: { code: LONG_TEXT, label: 'agentd 日志' } },
  { name: 'nowrap', props: { code: LOG_TEXT, wrap: false, label: 'agentd 日志' } },
];
