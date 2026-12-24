import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import zhAppCommon from '../../../protocol/i18n/zh-Hans/appCommon.json';
import i18n from '../../src/i18n';
import { unmasked } from '../../src/i18n/unmask';
// Loaded here, not inside a test: a cold load on a busy machine outlasts the wait of the first test that needs it.
import '../../src/locales/en';

afterEach(() => i18n.changeLanguage('zh-Hans'));

it('reads each redaction marker in the display language and leaves the rest of the text', async () => {
  const text = '号码是 [已遮蔽:电话]，token=[已遮蔽:密钥] [other]';
  expect(unmasked(text)).toBe(text);
  await i18n.changeLanguage('en');
  expect(unmasked(text)).toBe('号码是 [hidden: phone]，token=[hidden: key] [other]');
  expect(unmasked('[已遮蔽:邮箱 12] [已遮蔽:邮箱 x]')).toBe('[hidden: email 12] [已遮蔽:邮箱 x]');
});

it('knows every marker agentd writes', () => {
  const markers = new Set<string>();
  for (const file of ['agent/agentd/brain/egress.py', 'agent/agentd/character_agent/services/product_guide.py']) {
    const src = readFileSync(resolve(process.cwd(), '..', file), 'utf-8');
    for (const m of src.matchAll(/\[已遮蔽:([^\]{}$\\#\d ]+)[^\]{}$\\]*\]/g)) markers.add(`[已遮蔽:${m[1]}]`);
    // Labels the checked() helpers put into `[已遮蔽:<label>]`.
    for (const m of src.matchAll(/checked\((?:"[a-z_]+", )?["']([^"']+)["']/g)) markers.add(`[已遮蔽:${m[1]}]`);
  }
  expect(markers.size).toBeGreaterThan(3);
  expect([...markers].filter((m) => !Object.values(zhAppCommon.mask).includes(m))).toEqual([]);
});
