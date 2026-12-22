// Redaction markers in agentd's text read in the display language where the page shows it; zh-Hans shows the data as it is.
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import zhAppCommon from '../../../protocol/i18n/zh-Hans/appCommon.json';
import i18n from '../../src/i18n';
import { unmasked } from '../../src/i18n/unmask';

afterEach(() => i18n.changeLanguage('zh-Hans'));

it('reads each marker in the display language and leaves the rest of the text', async () => {
  const text = '号码是 [已遮蔽:电话]，邮箱 [已遮蔽:邮箱]，token=[已遮蔽:密钥]';
  expect(unmasked(text)).toBe(text);
  await i18n.changeLanguage('en');
  expect(unmasked(text)).toBe('号码是 [hidden: phone]，邮箱 [hidden: email]，token=[hidden: key]');
  expect(unmasked('[not a marker]')).toBe('[not a marker]');
  await i18n.changeLanguage('ja');
  expect(unmasked('[已遮蔽:银行卡]')).toBe('[非表示:カード番号]');
});

it('knows every marker agentd and the shell write', async () => {
  const markers = new Set<string>();
  for (const file of ['agent/agentd/brain/egress.py', 'agent/agentd/brain/look.py', 'app/electron/src/common/attention.ts']) {
    const src = readFileSync(resolve(process.cwd(), '..', file), 'utf-8');
    for (const m of src.matchAll(/\[已遮蔽:([^\]{}$\\]+)\]/g)) markers.add(m[0]);
    // Labels the checked() helpers put into `[已遮蔽:<label>]`.
    for (const m of src.matchAll(/checked\((?:"[a-z_]+", )?["']([^"']+)["']/g)) markers.add(`[已遮蔽:${m[1]}]`);
  }
  expect(markers).toContain('[已遮蔽:地址]');
  expect(markers).toContain('[已遮蔽:身份证]');
  const known = Object.values(zhAppCommon.mask);
  for (const marker of markers) expect(known, marker).toContain(marker);
  await i18n.changeLanguage('en');
  expect(unmasked('connect 127.0.0.1 → [已遮蔽:地址]')).toBe('connect 127.0.0.1 → [hidden: address]');
});
