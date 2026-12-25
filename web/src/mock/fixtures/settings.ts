import type { WireKernelModels } from '../../domain/wire';

/** `GET /character/models` per kernel; ACP agents list none, so their rows keep the model id field. */
export const KERNEL_MODELS: Partial<Record<string, WireKernelModels>> = {
  codex: {
    kernel: 'codex',
    models: [
      { id: 'gpt-6.2-sol', name: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], default_effort: 'low', default: true },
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
