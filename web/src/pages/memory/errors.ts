import { BRIDGE_REFUSED, isConflict } from '../../bridge/agentd';
import { callErrorText } from '../../domain/errorText';

const REASON: Readonly<Record<string, string>> = {
  no_memory: '记忆功能未开启',
  unknown_fact: '该记忆条目已不存在',
  invalid_text: '内容为空或超过 500 字符',
  invalid_kind: '记忆类型无效',
  no_episodes: '活动记录未开启',
  unknown_episode: '该活动片段已不存在',
  invalid_title: '标题为空或过长',
  invalid_description: '描述为空或过长',
  page_text_off: '未开启读取窗口文字权限',
  source_permission_revoked: '来源授权已撤销',
  evidence_expired: '出处原文仅保留 48 小时，该片段已过期清理',
  task_understanding_unavailable: '任务理解功能未开启',
  no_attention: '屏幕感知未开启',
};

/** One short line for a failed request; never the raw JSON. */
export const errorText = (e: unknown): string =>
  callErrorText(e, {
    codes: REASON,
    isConflict,
    bridgeRefused: BRIDGE_REFUSED,
    bridgeRefusedText: '当前窗口无权发起该请求',
  });
