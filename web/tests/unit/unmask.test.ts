import { afterEach, expect, it } from 'vitest';
import redaction from '../../../protocol/C10-shared-files/fixtures/redaction-cases.json';
import i18n from '../../src/i18n';
import { unmasked } from '../../src/i18n/unmask';
// Loaded here, not inside a test: a cold load on a busy machine outlasts the wait of the first test that needs it.
import '../../src/locales/en';
import '../../src/locales/ja';

afterEach(() => i18n.changeLanguage('zh-Hans'));

it('reads each redaction marker in the display language and leaves the rest of the text', async () => {
  const text = '号码是 [已遮蔽:电话]，token=[已遮蔽:密钥] [other]';
  expect(unmasked(text)).toBe(text);
  await i18n.changeLanguage('en');
  expect(unmasked(text)).toBe('号码是 [hidden: phone]，token=[hidden: key] [other]');
  const samples = redaction.cases.map((c) => c.redacted).join('\n') + ' [已遮蔽:地址]';
  const numbered = '[已遮蔽:邮箱 12] [已遮蔽:邮箱 x]';
  expect(unmasked(numbered)).toBe('[hidden: email 12] [已遮蔽:邮箱 x]');
  expect(unmasked(samples)).not.toContain('[已遮蔽:');
  await i18n.changeLanguage('ja');
  expect(unmasked(numbered)).toBe('[非表示:メール 12] [已遮蔽:邮箱 x]');
  expect(unmasked(samples)).not.toContain('[已遮蔽:');
});
