import { create } from 'zustand';
import i18next from '../i18n';
import { navigate } from './nav';
import { getPlugins } from './plugins';
import { pluginBlock } from './switches';
import { toast } from './toast';

/** Words on their way to the input of 对话, null when none: the page adds them to what is typed there and focuses it. */
export const useChatInput = create<{ words: string | null }>(() => ({ words: null }));

/** Puts `words` in the input of 对话, unsent, and opens it. */
export function openChatDraft(words: string) {
  useChatInput.setState((s) => ({ words: [s.words, words].filter(Boolean).join('\n') }));
  if (!window.location.hash.startsWith('#/chat')) navigate({ page: 'chat' });
}

/** 派发任务: the input of 对话, on the topic shown when 对话 is open; while personal_agent cannot be used the card that fixes it on 功能, saying why. */
export function openTaskChat(words = '') {
  const b = pluginBlock('personal_agent', getPlugins());
  if (b) {
    toast(i18next.t('shell:newTask.blocked', { reason: b.reason }), { severity: 'warning' });
    navigate(b.to);
    return;
  }
  openChatDraft(words);
}
