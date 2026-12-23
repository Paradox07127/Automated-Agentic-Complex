import type { NavTarget } from '../../shell/nav';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';

/** The tabs of the 公告 window. */
export type CodexTab = 'notice' | 'manual' | 'trouble';

export type CodexGoal = 'all' | 'companion' | 'screen' | 'coding' | 'creative';

export type SetupTier = 'ready' | 'account' | 'self_host';

export interface CodexGroup {
  id: string;
  label: string;
  labelEn?: string;
}

/** A manual page's text in one language. */
export type CodexEntryText = Pick<CodexEntry, 'title' | 'body' | 'more'>;

/** title, body and more are those of the display language: English and Japanese read the English ones, if there are any. */
export interface CodexEntry {
  id: string;
  group: string;
  title: string;
  order: number;
  plugin?: PluginId;
  target?: NavTarget;
  /** Strong tour id 带我用 starts. */
  tour?: string;
  /** Markdown (see MarkdownView), up to the text's `<!-- web -->` line. */
  body: string;
  /** The website shows more of it. */
  more?: true;
  /** The page has an `.en.md`. */
  english: boolean;
}

export interface CodexNotice {
  id: string;
  tag?: 'RELEASE' | 'GUIDE' | 'SYSTEM';
  date: string;
  title: string;
  titleEn?: string;
  summary?: string;
  summaryEn?: string;
  body: string;
  bodyEn?: string;
  /** Short line on the notice's picture. */
  banner?: string;
  bannerEn?: string;
  /** The first and last app version it is for, `<x.y.z>` or `<x.y.z>-<date>.<count>`. */
  min_version?: string;
  max_version?: string;
}

export interface CodexShowcaseItem {
  id: PluginId;
  goal: Exclude<CodexGoal, 'all'>;
  tier: SetupTier;
  /** Linked manual entry id in docs/manual. */
  docId: string;
  /** Optional linked deployment guide id. */
  guideId?: string;
  /** The manual entry holding its deployment steps, opened in the app where it has no guide on the website. */
  guideEntryId?: string;
  /** Optional strong tour id. */
  tour?: string;
}

export interface CodexOpenDetail {
  tab?: CodexTab;
  /** The notice the 公告 tab opens. */
  noticeId?: string;
  entryId?: string;
  /** Opens the guide's page on the website in place of the window. */
  guideId?: string;
}
