// 和角色打牌: what the table shows and which keys it offers for each snapshot agentd sends, and what a refused step says.
import { QueryClientProvider } from '@tanstack/react-query';
import { createMemoryHistory, createRootRoute, createRouter, RouterProvider } from '@tanstack/react-router';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getBridge, type StreamEvent } from '../../src/bridge';
import { createQueryClient } from '../../src/data/queryClient';
import type { WireCard, WireGame } from '../../src/pages/play/api';
import { PlayGate } from '../../src/pages/play/Gate';
import { ToastHost } from '../../src/shell/toast';
import { pluginsOn, pluginsReset } from './plugins';

const card = (rank: number, suit: WireCard['suit'] = 'spades'): WireCard => ({ rank, suit, face_up: true });

function game(o: Partial<WireGame> & { user?: Partial<WireGame['sides']['user']>; character?: Partial<WireGame['sides']['character']> } = {}): WireGame {
  const side = { hand: [card(9), card(4, 'hearts')], points: 13, score_cap: 21, busted: false, stood: false, hp: 10, hp_lost: 0, deck_count: 8 };
  const { user, character, ...rest } = o;
  return {
    round: 2, turn: 3, phase: 'play', dealer: 'user', to_move: 'user', legal_actions: ['hit', 'stand'], choice_s: 15, choice_left_s: 12, max_hp: 10,
    hp_at_stake: 2, sides: { user: { ...side, ...user }, character: { ...side, ...character } }, round_winner: null, winner: null, events: [],
    ...rest,
  };
}

const TURN = game();
const WAIT = game({ to_move: 'character', legal_actions: ['advance'], choice_left_s: null, user: { stood: true, points: 18 } });
const ROUND = game({
  phase: 'round_over', to_move: null, legal_actions: ['advance'], round_winner: 'user', choice_left_s: null,
  user: { stood: true, points: 20 }, character: { busted: true, points: 24, hp: 8, hp_lost: 2 },
  events: [{ type: 'bust', side: 'character' }, { type: 'round_end', winner: 'user', hp_loss: { character: 2 } }],
});
const OVER = game({
  round: 4, hp_at_stake: 3, phase: 'game_over', to_move: null, legal_actions: [], round_winner: 'character', winner: 'character', choice_left_s: null,
  user: { busted: true, points: 23, hp: 0, hp_lost: 3 }, character: { stood: true, points: 19 },
  events: [{ type: 'round_end', winner: 'character', hp_loss: { user: 3 } }, { type: 'game_end', winner: 'character' }],
});

/** agentd's /play/blackjack: GET answers `table`; each POST answers `reply` (a status and body). Returns the paths asked. */
function asAgentd(table: WireGame | null, reply: { status: number; body: unknown } = { status: 200, body: { game: table } }) {
  const paths: string[] = [];
  vi.spyOn(getBridge().agentd, 'request').mockImplementation(async (method, path) => {
    paths.push(`${method} ${path}`);
    const res = method === 'GET' ? { status: 200, body: { game: table } } : reply;
    const code = (res.body as { error?: string } | null)?.error;
    return { ...res, ...(code ? { error: { code } } : {}) } as never;
  });
  return paths;
}

function mount() {
  const root = createRootRoute({
    component: () => (
      <>
        <PlayGate />
        <ToastHost />
      </>
    ),
  });
  const router = createRouter({ routeTree: root, history: createMemoryHistory({ initialEntries: ['/?still=1'] }) });
  render(
    <QueryClientProvider client={createQueryClient()}>
      <RouterProvider router={router} />
    </QueryClientProvider>,
  );
}

const settle = () => act(async () => new Promise((r) => setTimeout(r, 50)));
const keyNames = () => screen.queryAllByRole('button').map((b) => b.textContent);
const isOn = (name: string) => screen.getByRole('button', { name }).getAttribute('aria-disabled') !== 'true';

beforeEach(() => pluginsOn('card_game'));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  pluginsReset();
});

describe('和角色打牌 table', () => {
  it('without a game offers only 开始', async () => {
    asAgentd(null);
    mount();
    await screen.findByRole('button', { name: '开始' });
    expect(keyNames()).toEqual(['开始']);
    expect(screen.getByRole('status').textContent).toContain('比谁更接近 21 点');
  });

  it("on the user's turn offers 要牌 and 停牌, the stake and 结束这一局", async () => {
    asAgentd(TURN);
    mount();
    await settle();
    expect(keyNames()).toEqual(['要牌', '停牌', '结束这一局']);
    expect(isOn('要牌') && isOn('停牌')).toBe(true);
    expect(screen.getByRole('status').textContent).toBe('轮到你：再要一张牌，或者停牌。');
    expect(screen.getByText('这一轮输了扣 2 点血')).toBeTruthy();
    expect(screen.getAllByRole('meter').map((m) => m.getAttribute('aria-label'))).toEqual(['血量 10/10', '血量 10/10']);
    expect(screen.getByRole('list', { name: '你的手牌' }).querySelectorAll('[role="img"]')).toHaveLength(2);
  });

  it("shows the seconds left of the user's choice and 先手 by the side that reveals first", async () => {
    asAgentd(game({ dealer: 'character' }));
    mount();
    await settle();
    expect(screen.getByRole('timer').textContent).toBe('还剩 12 秒');
    expect(screen.getByRole('region', { name: '角色，13 点' }).textContent).toContain('先手');
    expect(screen.getByRole('region', { name: '你，13 点' }).textContent).not.toContain('先手');
  });

  it('reads the table again at each step agentd announces on the feed', async () => {
    let onEvent: ((e: StreamEvent) => void) | undefined;
    vi.spyOn(getBridge().feed, 'subscribe').mockImplementation((cb) => {
      onEvent = cb;
      return () => {};
    });
    const paths = asAgentd(TURN);
    mount();
    await settle();
    act(() => onEvent?.({ event: 'blackjack', id: null, data: '{"seq": 4, "cause": "turn"}' }));
    await settle();
    expect(paths).toEqual(['GET /play/blackjack', 'GET /play/blackjack']);
  });

  it('lets a key be pressed only when legal_actions has it', async () => {
    asAgentd(game({ legal_actions: ['hit'] }));
    mount();
    await settle();
    expect([isOn('要牌'), isOn('停牌')]).toEqual([true, false]);
  });

  it('while only the character draws offers 继续 alone and marks the user as stood', async () => {
    asAgentd(WAIT);
    mount();
    await settle();
    expect(keyNames()).toEqual(['继续', '结束这一局']);
    expect(screen.getByRole('status').textContent).toBe('你这一轮不再要牌，角色还在要牌。');
    expect(screen.getByRole('region', { name: '你，18 点' }).textContent).toContain('停牌');
  });

  it('after a round says who won and what it cost, and offers 下一轮', async () => {
    asAgentd(ROUND);
    mount();
    await settle();
    expect(keyNames()).toEqual(['下一轮', '结束这一局']);
    expect(screen.getByRole('status').textContent).toBe('这一轮你赢了，角色扣 2 点血。');
    expect(screen.getByRole('region', { name: '角色，24 点' }).textContent).toContain('爆牌');
    expect(screen.queryByText('这一轮输了扣 2 点血')).toBeNull();
  });

  it('after the game says who won and offers 再来一局, which starts a new one', async () => {
    const paths = asAgentd(OVER, { status: 200, body: { game: TURN } });
    mount();
    await settle();
    expect(keyNames()).toEqual(['再来一局']);
    expect(screen.getByRole('status').textContent).toBe('你的血扣光了，这一局角色赢了。');
    fireEvent.click(screen.getByRole('button', { name: '再来一局' }));
    await settle();
    expect(paths).toContain('POST /play/blackjack/start');
    expect(keyNames()).toEqual(['要牌', '停牌', '结束这一局']);
  });

  it('sends 要牌 as the hit action', async () => {
    const paths = asAgentd(TURN);
    mount();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: '要牌' }));
    await settle();
    expect(paths).toEqual(['GET /play/blackjack', 'POST /play/blackjack/act']);
    expect(vi.mocked(getBridge().agentd.request).mock.calls[1]?.[2]).toEqual({ action: 'hit' });
  });

  it('says why a refused step did nothing and reads the table again', async () => {
    const paths = asAgentd(TURN, { status: 409, body: { error: 'illegal_action' } });
    mount();
    await settle();
    fireEvent.click(screen.getByRole('button', { name: '停牌' }));
    await settle();
    expect(screen.getByText('现在不能这样做，牌桌已重新读取。')).toBeTruthy();
    expect(paths).toEqual(['GET /play/blackjack', 'POST /play/blackjack/act', 'GET /play/blackjack']);
  });

  it('with the plug-in off reads nothing and leads to its switch', async () => {
    pluginsReset();
    const paths = asAgentd(TURN);
    mount();
    await settle();
    expect(screen.getByText('和角色打牌')).toBeTruthy();
    expect(screen.getByRole('button', { name: '前往开启' })).toBeTruthy();
    expect(paths).toEqual([]);
  });
});
