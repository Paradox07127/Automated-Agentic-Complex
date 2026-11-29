import { readReasonText } from '../../domain/errorText';

const REASONS: Readonly<Record<string, string>> = {
  unknown_trace: '该轮次未记录事件',
  no_trace: '后台服务未启用事件记录库',
  no_memory: '后台服务未开启记忆功能',
  no_memory_journal: '后台服务未开启记忆功能',
};

/** One short reason for a failed read; only `offline` means agentd is gone. */
export const reasonOf = (e: unknown): string => readReasonText(e, REASONS);
