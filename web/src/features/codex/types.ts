import type { NavTarget } from '../../shell/nav';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';

export type CodexTab = 'start' | 'showcase' | 'manual' | 'guides' | 'notice';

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
  /** Strong tour id launched by 让她带我操作. */
  tour?: string;
  related: string[];
  /** Markdown body supporting paragraphs, headings, lists, code fences, tables, links and {key:hk_x} tokens. */
  body: string;
}

export interface CodexGuide {
  id: string;
  code: string;
  title: string;
  titleEn: string;
  subtitle: string;
  subtitleEn: string;
  tier: SetupTier;
  hardware?: string;
  hardwareEn?: string;
  bodyZh: string;
  bodyEn: string;
  target?: NavTarget;
  tour?: string;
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
  docId?: string;
  guideId?: string;
}

export interface CodexShowcaseItem {
  id: PluginId;
  code: string;
  section: string;
  goal: Exclude<CodexGoal, 'all'>;
  tier: SetupTier;
  defaultOn: boolean;
  requires: readonly string[];
  permissions: readonly string[];
  requiredServices: readonly string[];
  cost: string;
  /** Linked manual entry id in docs/manual. */
  docId: string;
  /** Optional linked deployment guide id. */
  guideId?: string;
  /** Optional strong tour id. */
  tour?: string;
  /** Target navigation inside the app. */
  target: NavTarget;
  title: string;
  titleEn: string;
  tagline: string;
  taglineEn: string;
  triggers: readonly string[];
  triggersEn: readonly string[];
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
  guideId?: string;
  goal?: CodexGoal;
  query?: string;
  section?: string;
}
