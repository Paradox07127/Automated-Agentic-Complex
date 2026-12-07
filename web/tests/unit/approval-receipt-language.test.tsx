import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { DecisionReceipt } from '../../src/features/approval/DecisionReceipt';
import i18n from '../../src/i18n';

// The shell and agentd write a decided card's receipt as a Chinese protocol word; the card reads it in the display language.
afterEach(async () => {
  cleanup();
  await act(() => i18n.changeLanguage('zh-Hans'));
});

describe('decision receipt words', () => {
  it.each([
    ['zh-Hans', '已在别处处理', '已在别处处理'],
    ['en', '已在别处处理', 'Handled elsewhere'],
    ['ja', '已回答：本对话都允许', '回答済み：この会話ではすべて許可'],
    ['en', '已取消这次提问', 'Question cancelled'],
  ])('in %s, the receipt %s reads %s', async (lang, text, shown) => {
    await act(() => i18n.changeLanguage(lang));
    const kind = text.includes('取消') ? 'denied' : text.includes('允许') ? 'approved' : 'elsewhere';
    const { container } = render(<DecisionReceipt outcome={{ kind, at: 0, text }} origin="own" />);
    expect(container.textContent).toContain(shown);
    if (lang !== 'zh-Hans') expect(container.textContent).not.toContain(text);
  });

  it('a reason agentd wrote in its own words stays as written', async () => {
    await act(() => i18n.changeLanguage('en'));
    const { container } = render(<DecisionReceipt outcome={{ kind: 'denied', at: 0, text: 'too risky' }} origin="own" />);
    expect(container.textContent).toContain('too risky');
  });
});
