// Each node of 功能 as GET /plugins lists it: what it adds elsewhere while on, its icon, name and line.
import type { PluginId, PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import i18next, { tKey } from '../../i18n';
import { localized, type UserPlugin } from '../../shell/pluginTable';
import { unmet } from '../../shell/switches';
import type { RuntimeView } from '../settings/ctx';
import type { IconName } from '../../ui';

export interface FeatureEntry {
  id: string;
  /** The line icon the table names; a user plug-in's own picture is a data: URL or none. */
  icon: string | null;
  /** `<place>.<key>` (protocol/plugins/plugins.json `entries`). */
  entries: readonly string[];
  requires: readonly string[];
  works_with: readonly string[];
  user: UserPlugin | null;
}

/** Pages take their nav name; the desktop and shell places their own. */
const PAGES: ReadonlySet<string> = new Set(['chat', 'memory', 'home', 'tasks', 'dailyReport', 'operator', 'settings']);

const placeText = (p: string) => (PAGES.has(p) ? tKey(`common:nav.${p as 'chat'}`) : tKey(`settings:featureBoard.place.${p as 'palette'}`));

/** `assign`: 派发任务's key as the user reads it; none while it is cleared. */
export function entriesOf(e: FeatureEntry, assign: string | undefined): Array<{ place: string; what: string }> {
  if (e.user) {
    const names = e.user.actions.map((a) => localized(a.title)).join(i18next.t('userPlugins:detail.namesSep'));
    return names
      ? [
          { place: i18next.t('userPlugins:detail.quick'), what: i18next.t('userPlugins:detail.quickValue', { names }) },
          { place: i18next.t('userPlugins:detail.palette'), what: i18next.t('userPlugins:detail.paletteValue', { names }) },
        ]
      : [];
  }
  return e.entries.map((item) => {
    const [place = '', key = ''] = item.split('.');
    return { place: placeText(place), what: tKey(`settings:featureBoard.entry.${e.id}.${key}` as 'settings:featureBoard.entry.light_ai.page', { key: assign ?? '' }) };
  });
}

/** A user plug-in's own picture is drawn from `src`; the puzzle piece stands for one without. */
export const iconOf = (icon: string | null): IconName => (icon ?? 'component') as IconName;

const builtin = (id: string) => !id.includes('.');

export const effectOf = (e: FeatureEntry): string => (e.user ? localized(e.user.description ?? e.user.prompt) : tKey(`settings:featureBoard.effect.${e.id as PluginId}`));

export const nameOf = (id: string, user?: UserPlugin | null): string =>
  user ? localized(user.name) : builtin(id) ? i18next.t(`plugins:${id as PluginId}`) : id;

/** The built-ins `requires` names that are off: of each `a|b`, the first. */
export const unmetOf = (requires: readonly string[], on: (id: string) => boolean): PluginId[] =>
  unmet(requires, on).map((r) => r.split('|')[0] as PluginId);

/** What a user plug-in sends out. The conversation goes with every action; named alone only when it reads nothing else. */
export const outboundOf = (p: UserPlugin): string[] =>
  p.outbound.filter((k) => k !== 'kernel' || p.outbound.length === 1).map((k) => i18next.t(`userPlugins:outbound.${k as 'kernel'}`));

/** What a plug-in costs, in words. A model-billed one runs on the AI engine's account: the user's own account and quota while the
 *  engine signs in by itself (`/character/runtime` auth_source existing_login or product_login), billed by usage on an API key. */
export const costText = (cost: Exclude<(typeof PLUGINS)[number]['cost'], 'none'>, runtime: RuntimeView | null): string =>
  cost === 'model' && (runtime?.wire.auth_source === 'existing_login' || runtime?.wire.auth_source === 'product_login')
    ? i18next.t('settings:feature.cost.ownLogin')
    : i18next.t(`settings:feature.cost.${cost}`);
