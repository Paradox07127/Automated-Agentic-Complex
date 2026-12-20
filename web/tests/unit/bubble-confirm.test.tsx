import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, StackPayload } from '../../src/bridge/protocol';
import i18next from '../../src/i18n';
import { BubbleRoot } from '../../src/surfaces/desktop/BubbleRoot';
import { stubMatchMedia } from './mediaStub';
import { pluginsReset } from './plugins';

// 要你批准 in the small yellow-band window beside her head: 拒绝 and 批准 on its bottom edge, the seconds left on the band, and a
// dangerous one says the rule it hit.

stubMatchMedia();
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  delete window.agenticComplex;
  window.location.hash = '';
  pluginsReset();
});

type Card = StackPayload['cards'][number];

function mountBubble(plugins = '') {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = plugins ? `#/bubble?plugins=${plugins}` : '#/bubble';
  let cards: ((p: StackPayload) => void) | null = null;
  vi.spyOn(bridge.stack, 'onCards').mockImplementation((cb) => {
    cards = cb;
    return () => {};
  });
  render(<BubbleRoot />);
  return { bridge, cards: (list: Card[]) => flush(async () => cards?.({ now: Date.now(), cards: list, history: [] })) };
}

/** A `Bash` approval fetched just now with 48 s left of its 55 s. */
function approvalCard(dangerous = false): Card {
  const now = Date.now();
  const id = 'a1';
  return {
    id, kind: 'approval', at: now, session: 'terminal', task_id: null,
    item: {
      id, kind: 'approval', task_id: null, title: '运行命令', source: 'Codex', since: now, generation: 1, approval_kind: 'tool', agent: 'codex',
      display_session: 's1', session_id: 's1', tool: 'Bash', cmd: dangerous ? 'sudo rm -rf /usr/local/x' : 'swift build', cwd: '~/x', dangerous,
      ...(dangerous ? { danger_rule: 'rm_recursive' } : {}), options: ['allow', 'deny'], session_scope: null, dispatch: null, status: 'pending',
      window_s: 55, seconds_left: 48, fetched_at: now,
    },
  };
}

describe('the bubble approval card', () => {
  it('keeps 拒绝 │ 批准 only, even where the main window offers 本对话都允许', async () => {
    const plain = approvalCard() as Extract<Card, { kind: 'approval' }>;
    const scoped = { ...plain, item: { ...plain.item, scope_ok: true } } as Card;
    const b = mountBubble();
    await b.cards([scoped]);
    const card = screen.getByRole('alertdialog', { name: /^待批准：/ });
    expect(within(card).getAllByRole('button').map((x) => x.textContent || x.getAttribute('aria-label'))).toEqual(['收起', '拒绝', '批准']);
  });
});

describe('the bubble approval card: a dangerous 批准', () => {
  const allowButton = () => within(screen.getByRole('alertdialog', { name: /^待批准：/ })).getByRole('button', { name: /批准$/ });

  it('takes two clicks: the first turns it into 确认批准, only the second decides with { confirmed: true }', async () => {
    const danger = approvalCard(true);
    const b = mountBubble();
    const decide = vi.spyOn(b.bridge.stack, 'decide').mockResolvedValue(undefined);
    await b.cards([danger]);
    fireEvent.click(allowButton());
    expect(decide).not.toHaveBeenCalled();
    expect(allowButton().textContent).toContain('确认批准');
    fireEvent.click(allowButton());
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls[0]![2]).toEqual({ confirmed: true });
  });

  it('a declined native confirm shows on the card, which keeps its buttons', async () => {
    const plain = approvalCard();
    const b = mountBubble();
    vi.spyOn(b.bridge.stack, 'decide').mockRejectedValue(Object.assign(new Error('declined: native confirmation'), { code: 'declined' }));
    await b.cards([plain]);
    await flush(async () => fireEvent.click(allowButton()));
    const card = screen.getByRole('alertdialog', { name: /^待批准：/ });
    expect(within(card).getByRole('alert').textContent).toBe(i18next.t('surfaces:stack.toast.declined'));
    expect(within(card).getByRole('button', { name: '拒绝' })).toBeTruthy();
    expect(allowButton()).toBeTruthy();
  });

  it('a plain one decides on one click without confirmed', async () => {
    const b = mountBubble();
    const decide = vi.spyOn(b.bridge.stack, 'decide').mockResolvedValue(undefined);
    await b.cards([approvalCard()]);
    fireEvent.click(allowButton());
    expect(decide).toHaveBeenCalledTimes(1);
    expect(decide.mock.calls).toEqual([[expect.any(String), expect.anything(), undefined]]);
  });
});
