// Redaction markers in agentd's text read in the display language where the page shows it; zh-Hans shows the data as it is.
import { afterEach, expect, it } from 'vitest';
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
