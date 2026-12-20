import { describe, expect, it } from 'vitest';
import '../../src/i18n';
import { pluginsBody, USER_PLUGIN } from '../../src/mock/plugins';
import { paletteItems } from '../../src/shell/CmdPalette.data';
import { pluginActions, type PluginTable } from '../../src/shell/pluginTable';
import { DEFAULT_PLUGINS } from '../../src/shell/plugins';

const table = (on: boolean) => pluginsBody({ light_ai: true, screen_reading: true }, null, false, [{ ...USER_PLUGIN, on, state: on ? 'usable' : 'off' }]) as unknown as PluginTable;

describe('⌘K 插件 group', () => {
  it('lists each action of a user plug-in after 直接做, with its plug-in and what it reads', () => {
    const items = paletteItems('翻译', [], undefined, {}, {}, DEFAULT_PLUGINS, { dev: false, saved: DEFAULT_PLUGINS, pi: true }, pluginActions(table(true)));
    const groups = [...new Set(items.map((i) => i.group))];
    expect(groups.indexOf('插件')).toBe(groups.indexOf('直接做') + 1);
    const row = items.find((i) => i.label === '翻译截图')!;
    expect(row.hint).toBe('截图翻译 · 那一屏');
    expect(row.run).toMatchObject({ kind: 'pluginAction', plugin: USER_PLUGIN.id, action: 'translate', text: '翻译' });
  });

  it('greys the actions of a plug-in that is off, with why', () => {
    const row = paletteItems('翻译', [], undefined, {}, {}, DEFAULT_PLUGINS, { dev: false, saved: DEFAULT_PLUGINS, pi: true }, pluginActions(table(false))).find((i) => i.label === '翻译截图')!;
    expect(row.run).toEqual({ kind: 'off', reason: '「截图翻译」已关闭' });
  });

  it('after the plug-in group, a 功能 row opens the plug-in\'s details on the features canvas', () => {
    const items = paletteItems('翻译', [], undefined, {}, {}, DEFAULT_PLUGINS, { dev: false, saved: DEFAULT_PLUGINS, pi: true }, pluginActions(table(true)));
    const groups = [...new Set(items.map((i) => i.group))];
    expect(groups.indexOf('功能')).toBe(groups.indexOf('插件') + 1);
    const row = items.find((i) => i.label === '打开「截图翻译」的详情')!;
    expect(row.hint).toBe('功能 · 插件');
    expect(row.run).toEqual({ kind: 'nav', target: { page: 'features', item: USER_PLUGIN.id } });
  });
});
