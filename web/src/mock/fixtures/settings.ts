import type { PermissionRow, RuntimeInfo } from '../../domain';
import { fromRuntimePublic } from '../../domain/adapt';
import type { WireKernelModels } from '../../domain/wire';
import { WIRE_RUNTIME } from './wire/system';

/** Kernel runtimes, one per backend (`/character/runtime` available_backends + installed_runtimes). */
export const RUNTIMES: RuntimeInfo[] = fromRuntimePublic(WIRE_RUNTIME).runtimes;

/**
 * System permissions. Screen recording is granted because today's screenshot budget is in use;
 * automation is the one open issue that diag links to.
 */
export const PERMISSIONS: PermissionRow[] = [
  { kind: 'screenRecording', label: '屏幕录制', purpose: '用于屏幕识读', state: 'granted', features: ['屏幕识读', '附上截图', '今日截图额度'] },
  { kind: 'accessibility', label: '辅助功能', purpose: '读窗口文字、操作电脑', state: 'granted', features: ['读窗口文字', '操作电脑'] },
  { kind: 'microphone', label: '麦克风与语音识别', purpose: '按住说话', state: 'granted', features: ['按住说话'] },
  { kind: 'automation', label: '自动化', purpose: '读浏览器网址、跳到终端', state: 'denied', features: ['读浏览器网址', '跳到终端'] },
  { kind: 'notifications', label: '通知', purpose: '系统通知', state: 'granted', features: ['系统通知'] },
];

/** `GET /character/models` per kernel; ACP agents list none, so their rows keep the model id field. */
export const KERNEL_MODELS: Partial<Record<string, WireKernelModels>> = {
  codex: {
    kernel: 'codex',
    models: [
      { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'low', default: true },
      { id: 'gpt-6.2-sol-mini', name: 'GPT-6.2-Sol-Mini', efforts: ['low', 'medium', 'high'], default_effort: 'medium', default: false },
    ],
    listed_at: 1796000000,
  },
  claude: {
    kernel: 'claude',
    models: [
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], default_effort: 'high', default: true },
      { id: 'claude-sonnet-5', name: 'Claude Sonnet 5', efforts: ['low', 'medium', 'high'], default_effort: null, default: false },
      { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', efforts: [], default_effort: null, default: false },
    ],
    listed_at: 1796000000,
  },
  pi: {
    kernel: 'pi',
    models: [{ id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5', efforts: ['low', 'medium', 'high'], default_effort: null, default: true }],
    listed_at: 1796000000,
  },
};

export { SETTING_GROUPS } from '../../pages/settings/groups';
