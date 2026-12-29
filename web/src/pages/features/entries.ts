// Each node of 功能 as GET /plugins lists it: what it adds elsewhere while on, its icon, name and line.
import type { PluginId, PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { keyText } from '../../bridge/platformText';
import i18next, { tKey } from '../../i18n';
import { localized, type UserPlugin } from '../../shell/pluginTable';
import { unmet } from '../../shell/switches';
import type { KitGlyphName } from '../../ui/game';
import type { RuntimeView } from '../settings/ctx';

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

export function entriesOf(e: FeatureEntry): Array<{ place: string; what: string }> {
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
    return { place: placeText(place), what: tKey(`settings:featureBoard.entry.${e.id}.${key}` as 'settings:featureBoard.entry.light_ai.page', { key: keyText('⌘N') }) };
  });
}

/** The game sprite drawn for each line icon of the table, and its size in a 38 px square. */
const SPRITE: Readonly<Record<string, [KitGlyphName, number]>> = {
  'g-chat': ['sns_icon_chat', 24],
  voice: ['icon_profile_voice', 34],
  look: ['icon_explore', 24],
  search: ['icon_magnifier', 20],
  history: ['hubdata', 24],
  file: ['icon_dialogue', 24],
  'g-task': ['mission', 24],
  kernel: ['btn_techtree', 24],
  hand: ['icon_mouseinfo', 30],
  hub: ['charfomation_icon', 24],
  star: ['icon_btn_lv3_rotation', 24],
  play: ['icon_settings_video', 24],
  radio: ['icon_jump_btn_character', 24],
  grid: ['game_tool_icon', 24],
  sun: ['adventurebook_icon', 24],
  eye: ['icon_common_live', 24],
  'g-window': ['icon_sns_chat_06', 28],
};

/** A user plug-in's picture is no game sprite: FeatureIcon draws it from `src`, and the magnifier stands for one without. */
export const iconOf = (icon: string | null): [KitGlyphName, number] => SPRITE[icon ?? ''] ?? ['icon_magnifier', 20];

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
