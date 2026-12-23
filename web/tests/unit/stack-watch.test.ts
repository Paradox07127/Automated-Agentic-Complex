import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, DesktopStackCard, StackPayload, StreamEvent } from '../../src/bridge/protocol';
import { collapseCard, settleCard, watchStack } from '../../src/bridge/stackCards';
import i18next from '../../src/i18n';

// The desktop stack a page shows: agentd's cards worded for the page and with its own receipts, then the shell's own; the
// shell losing agentd drops agentd's; each card's steps go to whoever raised it.

afterEach(() => {
  vi.restoreAllMocks();
  delete window.agenticComplex;
});

const shown = { presentation: { mode: 'card', system_note: false } };
const question = { id: 'q1', kind: 'question', at: 2, item: { id: 'q1', kind: 'question', interaction_kind: 'question', source: '', questions: [] }, ...shown };
const coding = { id: 'c-t1', kind: 'review', source: 'coding', at: 3, reason: 'no_verify_cmd', summary: '', item: { id: 'c-t1', task_id: 'task:t1', source: 'Codex │ x' }, delivery: { summary: '' }, ...shown };
const approval = { id: 'a1', kind: 'approval', at: 1, item: { id: 'a1' }, ...shown };
const view = (cards: unknown[]) => ({ cards, history: [{ id: 'h-rem-c1-5', at: 5, title: '交周报', card: { id: 'rem-c1', kind: 'notice', at: 4 } }], pending_count: 1, notes: [], now: 9 });
const voice = { id: 'voice-hint', kind: 'notice', variant: 'voice', at: 6, title: '麦克风被拒', phase: 'mic_denied' } as const;

function harness() {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'stack', still: true });
  window.agenticComplex = bridge;
  let native: ((p: StackPayload) => void) | null = null;
  let feed: ((e: StreamEvent) => void) | null = null;
  let reload: (() => void) | undefined;
  vi.spyOn(bridge.stack, 'onCards').mockImplementation((cb) => {
    native = cb;
    return () => {};
  });
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation((cb, onReload) => {
    feed = cb;
    reload = onReload;
    return () => {};
  });
  const request = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path) =>
    method === 'GET' && path === '/stack?watched=1' ? { status: 200, body: view([approval]) } : { status: 200, body: { ok: true } });
  const collapse = vi.spyOn(bridge.stack, 'collapse').mockResolvedValue(undefined);
  const pushes: StackPayload[] = [];
  const stop = watchStack((p) => pushes.push(p));
  return {
    request, collapse, pushes, stop,
    native: (p: Partial<StackPayload>) => native?.({ now: 7, cards: [], history: [], ...p }),
    feed: (cards: unknown[]) => feed?.({ event: 'stack', id: null, data: JSON.stringify(view(cards)) }),
    reload: () => reload?.(),
    ids: () => pushes.at(-1)!.cards.map((c) => c.id),
  };
}

describe('watchStack', () => {
  it('shows agentd\'s cards, worded, before the shell\'s own, and none of agentd\'s once the shell lost it', async () => {
    const h = harness();
    h.native({ cards: [voice] });
    await vi.waitFor(() => expect(h.ids()).toEqual(['a1', 'voice-hint']));
    h.feed([question, coding]);
    const last = h.pushes.at(-1)!;
    expect(h.ids()).toEqual(['q1', 'c-t1', 'voice-hint']);
    expect((last.cards[0] as { item: { source: string } }).item.source).toBe('角色');
    expect((last.cards[1] as { summary: string }).summary).toBe('未配置校验命令，请人工复核结果。');
    expect(last.history).toEqual([]);
    h.native({ cards: [voice], offline: true });
    expect(h.ids()).toEqual(['voice-hint']);
    h.stop();
  });

  it('words a coding result whose check the chosen mode refused as such, not as a failure', async () => {
    const h = harness();
    h.native({});
    await vi.waitFor(() => expect(h.ids()).toEqual(['a1']));
    h.feed([{ ...coding, reason: 'verify_rejected' }]);
    const card = h.pushes.at(-1)!.cards[0] as { summary: string; delivery: { summary: string } };
    expect(card.summary).not.toBe('执行异常，请查看详情');
    expect(card.summary).toContain('校验命令');
    expect(card.delivery.summary).toBe(card.summary);
    h.stop();
  });

  it('drops a stack read answered after a newer stack event', async () => {
    const h = harness();
    h.native({});
    await vi.waitFor(() => expect(h.ids()).toEqual(['a1']));
    let answer: (v: { status: number; body: unknown }) => void = () => {};
    h.request.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve as typeof answer; }));
    h.reload();
    h.feed([question]);
    answer({ status: 200, body: view([]) });
    await new Promise((r) => setTimeout(r, 0));
    expect(h.ids()).toEqual(['q1']);
    h.stop();
  });

  it('passes on the shell\'s computer card whose step was refused, titled 操作未完成', async () => {
    const h = harness();
    const refused: DesktopStackCard = { id: 'computer-use', kind: 'notice', variant: 'computer', at: 6, title: i18next.t('appCommon:stack.computerUse.failed'),
      phase: 'failed', target_app: null, target_title: null, action: '', scopes: [] };
    h.native({ cards: [refused] });
    await vi.waitFor(() => expect(h.ids()).toEqual(['a1', 'computer-use']));
    expect(h.pushes.at(-1)!.cards[1]).toMatchObject({ phase: 'failed', title: '操作未完成' });
    h.stop();
  });

  it('keeps the page\'s own receipt on a card it decided and sends each card\'s collapse to whoever raised it', async () => {
    const h = harness();
    h.native({ cards: [voice] });
    await vi.waitFor(() => expect(h.ids()).toEqual(['a1', 'voice-hint']));
    settleCard('a1', '已批准', 'approved');
    h.feed([{ ...approval, outcome: { kind: 'elsewhere', at: 8, text: '已在别处处理' } }]);
    expect(h.pushes.at(-1)!.cards[0]).toMatchObject({ receipt: '已批准', outcome: { kind: 'approved', text: '已批准' } });
    await collapseCard('a1');
    await collapseCard('voice-hint');
    expect(h.request).toHaveBeenCalledWith('POST', '/stack/cards/a1/collapse', {}, undefined);
    expect(h.collapse.mock.calls).toEqual([['voice-hint']]);
    h.stop();
  });
});
