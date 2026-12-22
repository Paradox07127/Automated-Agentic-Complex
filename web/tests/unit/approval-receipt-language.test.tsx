import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import english from '../../../protocol/i18n/en/features.json';
import japanese from '../../../protocol/i18n/ja/features.json';
import { DecisionReceipt } from '../../src/features/approval/DecisionReceipt';
import i18n from '../../src/i18n';

// The shell and agentd write a decided card's receipt as a Chinese protocol word; the card reads it in the display language.
afterEach(async () => {
  cleanup();
  await act(() => i18n.changeLanguage('zh-Hans'));
});

describe('decision receipt words', () => {
  it.each([
    ['en', '已在别处处理', 'elsewhere', english.approval.receiptText.elsewhere],
    ['ja', '已批准（本会话同类操作）', 'approved', japanese.approval.receiptText.approvedSession],
  ] as const)('in %s, the receipt preserves the scope of %s', async (lang, text, kind, shown) => {
    await act(() => i18n.changeLanguage(lang));
    const { container } = render(<DecisionReceipt outcome={{ kind, at: 0, text }} origin="own" note="" />);
    expect(container.textContent).toContain(shown);
    expect(container.textContent).not.toContain(text);
  });
});
