// The search table's titles of 角色 rows against the labels the character page draws (app/electron/src/common/settings.ts, its
// labels in protocol/i18n settingsItems).
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import settingsItems from '../../../protocol/i18n/zh-Hans/settingsItems.json';
import { REGISTRY } from '../../src/pages/settings/registry';

/** Web id → schema label: settings.ts's id tables over the zh-Hans settingsItems labels by config key. */
function schemaLabels(): Map<string, string> {
  const src = readFileSync(resolve(__dirname, '../../../app/electron/src/common/settings.ts'), 'utf8');
  const labelOfKey = new Map(Object.entries(settingsItems.items));
  const out = new Map<string, string>();
  for (const m of src.matchAll(/\['([\w.]+)', (?:'[@\w]+', )?'(\w+)'\]/g)) {
    const label = labelOfKey.get(m[2]!);
    if (label && !out.has(m[1]!)) out.set(m[1]!, label);
  }
  return out;
}

describe('settings search titles', () => {
  // Native groups draw the registry's own title (labelOf); only 行为 and 画面 draw the schema's label.
  it('names every 行为 and 画面 row as those groups do', () => {
    const labels = schemaLabels();
    // 画面 draws 场景模式 as its 展示台 option's switch (sections.ts SWITCH_ROWS).
    labels.set('scn.mode', '展示台');
    // 触碰互动 is one switch over 分区域触碰响应 and 头部抚摸互动.
    labels.set('beh.touch', '触碰互动');
    const rows = REGISTRY.filter((r) => (r.group === 'behavior' || r.group === 'render') && labels.has(r.id));
    expect(rows.length).toBeGreaterThan(30);
    expect(rows.map((r) => [r.id, r.label])).toEqual(rows.map((r) => [r.id, labels.get(r.id)]));
  });
});
