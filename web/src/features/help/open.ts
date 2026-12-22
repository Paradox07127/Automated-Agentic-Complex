import { getBridge } from '../../bridge';
import i18next, { language } from '../../i18n';
import { toast } from '../../shell/toast';
import { guideUrl } from '../codex/links';
import type { CodexNotice, CodexOpenDetail } from '../codex/types';

/** A notice's texts in the interface's language; Japanese reads the English ones. */
export function noticeText(n: CodexNotice) {
  const en = language() !== 'zh-Hans';
  const summary = (en && n.summaryEn) || n.summary;
  const body = (en && n.bodyEn) || n.body;
  return { title: (en && n.titleEn) || n.title, banner: (en && n.bannerEn) || n.banner, body: summary && summary !== body ? `${summary}\n\n${body}` : body };
}

/** Window event that opens the 公告 window. */
export const OPEN_HELP = 'agentic-complex:help-open';

/** Opens a page of the website in the browser. */
export const openWeb = (url: string): void =>
  void getBridge().open.url(url).catch(() => toast(i18next.t('features:help.webFailed'), { severity: 'danger' }));

export const openHelp = (detail?: CodexOpenDetail): void => {
  if (detail?.guideId && !detail.entryId) return openWeb(guideUrl(detail.guideId));
  window.dispatchEvent(new CustomEvent<CodexOpenDetail | undefined>(OPEN_HELP, { detail }));
};
