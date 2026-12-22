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
    expect(row.run).toMatchObject({ kind: 'pluginAction', plugin: USER_PLUGIN.id, action: 'translate', text: '' });
  });

  it('a query that starts with an action\'s name hands it the words after the name; a typed action found by part of its name is greyed', () => {
    const items = (q: string) => paletteItems(q, [], undefined, {}, {}, DEFAULT_PLUGINS, { dev: false, saved: DEFAULT_PLUGINS, pi: true }, pluginActions(table(true)));
    expect(items('翻一句话 hello world').find((i) => i.label === '翻一句话')?.run).toMatchObject({ kind: 'pluginAction', action: 'phrase', text: 'hello world' });
    expect(items('翻').find((i) => i.label === '翻一句话')?.run).toEqual({ kind: 'off', reason: '「翻一句话」要你在后面打一句话再发' });
    expect(items('日语').find((i) => i.label === '日语翻译')?.run).toEqual({ kind: 'off', reason: '「日语翻译」要先选中一段文字，再打开快速输入' });
  });

  it('keeps a longer action whose name holds the query beside the shorter one the query starts with, the longer first', () => {
    const two = pluginsBody({ light_ai: true, screen_reading: true }, null, false, [{ ...USER_PLUGIN, actions: [
      { id: 'short', title: { 'zh-Hans': 'Translate', en: 'Translate', ja: 'Translate' }, inputs: ['typed'] },
      { id: 'long', title: { 'zh-Hans': 'Translate document', en: 'Translate document', ja: 'Translate document' }, inputs: ['screenshot'] },
    ] }]) as unknown as PluginTable;
    const items = paletteItems('Translate doc', [], undefined, {}, {}, DEFAULT_PLUGINS, { dev: false, saved: DEFAULT_PLUGINS, pi: true }, pluginActions(two));
    const rows = items.filter((i) => i.group === '插件');
    expect(rows.map((i) => i.label)).toEqual(['Translate document', 'Translate']);
    expect(rows[0]!.run).toMatchObject({ kind: 'pluginAction', action: 'long', text: '' });
    expect(rows[1]!.run).toMatchObject({ kind: 'pluginAction', action: 'short', text: 'doc' });
    const exact = paletteItems('Translate', [], undefined, {}, {}, DEFAULT_PLUGINS, { dev: false, saved: DEFAULT_PLUGINS, pi: true }, pluginActions(two));
    expect(exact.filter((i) => i.group === '插件').map((i) => i.label)).toEqual(['Translate', 'Translate document']);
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
