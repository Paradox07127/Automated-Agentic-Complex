import { describe, expect, it } from 'vitest';
import { pageRoutes } from '../../src/shell/registry';
import { parseDemo } from '../../src/shell/demo';
import { groupOf, searchSettings } from '../../src/pages/settings/registry';

describe('route registry', () => {
  it('keeps id, path and directory aligned and orders are unique', () => {
    const modules = import.meta.glob('../../src/pages/*/route.ts', { eager: true });
    const dirs = Object.keys(modules).map((k) => k.split('/').at(-2));
    expect(dirs.sort()).toEqual(pageRoutes.map((r) => r.id).sort());
    for (const r of pageRoutes) expect(r.path).toBe(`/${r.id}`);
    expect(new Set(pageRoutes.map((r) => r.order)).size).toBe(pageRoutes.length);
  });
});

describe('character settings search', () => {
  it('finds every character row under 行为 or 画面 and its section', () => {
    expect(searchSettings('描边')).toContainEqual(
      expect.objectContaining({ id: 'rnd.outline', group: 'render', section: '主光与轮廓' }),
    );
    expect(searchSettings('原地待机').find((r) => r.id === 'beh.stay')).toMatchObject({ group: 'behavior', section: '常用' });
    expect(searchSettings('舞蹈').find((r) => r.id === 'rnd.track')?.group).toBe('@mmd');
  });
});

describe('settings keys another row writes', () => {
  it('each lands in the group of the row that writes it', () => {
    expect(Object.fromEntries(['agent_sessions', 'grain', 'proactive', 'speakUp', 'brief_daily', 'beh.pat', 'plugins.harness_bridge'].map((id) => [id, groupOf(id)])))
      .toEqual({ agent_sessions: 'privacy', grain: 'privacy', proactive: 'speak', speakUp: 'speak', brief_daily: 'privacy', 'beh.pat': 'behavior', 'plugins.harness_bridge': 'kernel' });
  });
});

describe('demo URL state', () => {
  it('parses state, still, demo and theme', () => {
    expect(parseDemo('?state=loading&still=1&demo=palette&theme=light')).toEqual({
      state: 'loading',
      still: true,
      demo: 'palette',
      theme: 'light',
    });
  });

  it('ignores unknown states and leaves theme to the system', () => {
    expect(parseDemo('?state=bogus')).toEqual({ state: null, still: false, demo: null, theme: null });
  });
});

describe('model settings search', () => {
  it('finds the Pi catalog provider in 模型服务, where it is picked, and the compatible-API capability rows', () => {
    const ids = (q: string) => searchSettings(q).map((r) => r.id);
    expect(ids('openrouter')).toEqual(['svc']);
    expect(ids('上下文长度')).toContain('ctxWindow');
  });
});
