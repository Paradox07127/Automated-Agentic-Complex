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

export interface CodexEntry {
  id: string;
  group: string;
  title: string;
  order: number;
  plugin?: PluginId;
  target?: NavTarget;
  /** Strong tour id 带我用 starts. */
  tour?: string;
  related: string[];
  /** Markdown (see MarkdownView), up to the text's `<!-- web -->` line. */
  body: string;
  /** The website shows more of it. */
  more?: true;
}

export interface CodexGuide {
  id: string;
  title: string;
  titleEn: string;
  subtitle: string;
  subtitleEn: string;
  bodyZh: string;
  bodyEn: string;
}

export interface CodexNotice {
  id: string;
  tag: 'RELEASE' | 'GUIDE' | 'SYSTEM';
  date: string;
  title: string;
  titleEn?: string;
  summary: string;
  summaryEn?: string;
  body: string;
  bodyEn?: string;
  /** Short line on the notice's picture. */
  banner?: string;
  bannerEn?: string;
}

export interface CodexShowcaseItem {
  id: PluginId;
  goal: Exclude<CodexGoal, 'all'>;
  tier: SetupTier;
  /** Linked manual entry id in docs/manual. */
  docId: string;
  /** Optional linked deployment guide id. */
  guideId?: string;
  /** Optional strong tour id. */
  tour?: string;
}

export interface CodexRemoteBundle {
  version: string;
  updated_at?: string;
  notices?: CodexNotice[];
  entries?: Array<Partial<CodexEntry> & { id: string }>;
  guides?: Array<Partial<CodexGuide> & { id: string }>;
}

export interface CodexOpenDetail {
  tab?: CodexTab;
  entryId?: string;
  /** Opens the guide's page on the website in place of the window. */
  guideId?: string;
}
