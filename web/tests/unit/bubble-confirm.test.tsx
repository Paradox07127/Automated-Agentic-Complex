import { act as flush, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgentdResponse, AgenticComplexBridge, StackPayload } from '../../src/bridge/protocol';
import { DOUBLE_CLICK_MS } from '../../src/features/approval/ApprovalCard';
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

/** The bubble with an empty agentd stack, whose cards come on `stack.onCards`; `decision` answers each POST to agentd. */
function mountBubble(decision: AgentdResponse<unknown> = { status: 200, body: { ok: true } }) {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  window.location.hash = '#/bubble';
  let cards: ((p: StackPayload) => void) | null = null;
  vi.spyOn(bridge.stack, 'onCards').mockImplementation((cb) => {
    cards = cb;
    return () => {};
  });
  const request = bridge.agentd.request.bind(bridge.agentd);
  const posts = vi.spyOn(bridge.agentd, 'request').mockImplementation((method, path, body) => {
    if (method === 'GET' && path === '/stack?watched=1') return Promise.resolve({ status: 200, body: { cards: [], history: [], pending_count: 0, notes: [], now: Date.now() } });
    if (method === 'POST' && path.startsWith('/approvals/')) return Promise.resolve(decision);
    return request(method, path, body);
  });
  const decisions = () => posts.mock.calls.filter(([method, path]) => method === 'POST' && path.startsWith('/approvals/')).map(([, path, body]) => [path, body]);
  render(<BubbleRoot />);
  return { bridge, decisions, cards: (list: Card[]) => flush(async () => cards?.({ now: Date.now(), cards: list, history: [] })) };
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
  it('counts whole seconds when agentd sends a part of one', async () => {
    const card = approvalCard() as Extract<Card, { kind: 'approval' }>;
    const b = mountBubble();
    await b.cards([{ ...card, item: { ...card.item, seconds_left: 47.9995987415313 } }]);
    expect(screen.getByRole('timer').textContent).toBe('48 秒');
  });

  it('keeps 拒绝 │ 批准 only, even where the main window offers 本对话都允许', async () => {
    const plain = approvalCard() as Extract<Card, { kind: 'approval' }>;
    const scoped = { ...plain, item: { ...plain.item, scope_ok: true } } as Card;
    const b = mountBubble();
    await b.cards([scoped]);
    const card = screen.getByRole('alertdialog', { name: /^待批准：/ });
    expect(within(card).getAllByRole('button').map((x) => x.textContent || x.getAttribute('aria-label'))).toEqual(['收起', '拒绝', '批准']);
  });

  it('says which agent asks in which folder for a card as agentd\'s stack sends it', async () => {
    const plain = approvalCard() as Extract<Card, { kind: 'approval' }>;
    const b = mountBubble();
    await b.cards([{ ...plain, item: { ...plain.item, source: 'Codex · codex:s1', display_session: 'codex:s1', cwd: '/Users/me/endfield' } }]);
    const card = screen.getByRole('alertdialog', { name: /^待批准：/ });
    expect(card.textContent).toContain('Codex 想在「endfield」里运行');
    expect(card.textContent).not.toContain('codex:s1');
  });
});

describe('the bubble approval card: a dangerous 批准', () => {
  const allowButton = () => within(screen.getByRole('alertdialog', { name: /^待批准：/ })).getByRole('button', { name: /批准$/ });

  it('takes two clicks: the first turns it into 确认批准, only the second decides at agentd', async () => {
    const danger = approvalCard(true);
    const b = mountBubble();
    await b.cards([danger]);
    fireEvent.click(allowButton());
    expect(b.decisions()).toEqual([]);
    expect(allowButton().textContent).toContain('确认批准');
    // A second click within DOUBLE_CLICK_MS is the rest of a double click and confirms nothing.
    await flush(() => new Promise((r) => setTimeout(r, DOUBLE_CLICK_MS)));
    await flush(async () => fireEvent.click(allowButton()));
    expect(b.decisions()).toEqual([['/approvals/a1/decision', { decision: 'allow', generation: 1 }]]);
  });

  it('a declined native confirm shows on the card, which keeps its buttons', async () => {
    const plain = approvalCard();
    const b = mountBubble({ status: 0, body: null, error: { code: 'declined', detail: 'POST /approvals/a1/decision' } });
    await b.cards([plain]);
    await flush(async () => fireEvent.click(allowButton()));
    const card = screen.getByRole('alertdialog', { name: /^待批准：/ });
    expect(within(card).getByRole('alert').textContent).toBe(i18next.t('surfaces:stack.toast.declined'));
    expect(within(card).getByRole('button', { name: '拒绝' })).toBeTruthy();
    expect(allowButton()).toBeTruthy();
  });

  it('a plain one decides on one click', async () => {
    const b = mountBubble();
    await b.cards([approvalCard()]);
    await flush(async () => fireEvent.click(allowButton()));
    expect(b.decisions()).toEqual([['/approvals/a1/decision', { decision: 'allow', generation: 1 }]]);
  });
});
