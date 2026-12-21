import { getBridge } from '../../bridge';
import i18next from '../../i18n';
import { toast } from '../../shell/toast';
import { guideUrl } from '../codex/links';
import type { CodexOpenDetail } from '../codex/types';

/** Window event that opens the 公告 window. */
export const OPEN_HELP = 'agentic-complex:help-open';

/** Opens a page of the website in the browser. */
export const openWeb = (url: string): void =>
  void getBridge().open.url(url).catch(() => toast(i18next.t('features:help.webFailed'), { severity: 'danger' }));

export const openHelp = (detail?: CodexOpenDetail): void => {
  if (detail?.guideId && !detail.entryId) return openWeb(guideUrl(detail.guideId));
  window.dispatchEvent(new CustomEvent<CodexOpenDetail | undefined>(OPEN_HELP, { detail }));
};
