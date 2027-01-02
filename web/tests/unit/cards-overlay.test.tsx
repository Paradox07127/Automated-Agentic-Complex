import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { StreamEvent } from '../../src/bridge';
import type { CardRoom, WireCard, WireGame, WireSide } from '../../src/surfaces/desktop/cards/api';
import { CardsRoot } from '../../src/surfaces/desktop/CardsRoot';

const card = (rank: number, suit: WireCard['suit'] = 'spades'): WireCard => ({ rank, suit, face_up: true, enh: null, temp: false, uid: rank });

const side: WireSide = {
  hand: [card(9), card(4, 'hearts')], points: 13, score_cap: 21, base_cap: 21, extra_points: 0, base_extra: 0, busted: false, stood: false, hp: 10,
  hp_lost: 0, deck: [card(9), card(4, 'hearts')], gold: 5, relics: [], relics_used: 0, relic_slots: 4, slotless_relics: [], ready: false, bust_pct: 0, pick_tip: 'bust', remaining: [],
  deck_backs: [null, null], deck_uids: [9, 4], discards: [],
};
const game = (o: Partial<WireGame> = {}): WireGame => ({
  level: 'easy', round: 2, turn: 3, phase: 'play', dealer: 'user', legal_actions: ['hit', 'stand'], max_hp: 10,
  hp_at_stake: 2, sides: { user: side, character: side }, round_winner: null, winner: null, events: [], shop: null, pending: null, settle_left_s: null, reveal_left_s: null, decide_s: 0, settle_shown_s: 6.9, settle_count_s: 3.9, ...o,
});
const shopGame = (o: Partial<WireGame> = {}) => game({
  phase: 'shop', legal_actions: [],
  shop: { refresh_cost: 1, slots: [
    { kind: 'relic', slot_type: 'common', pool: null, discount: 0, id: 'R1', price: 3, full_price: 6, locked: false, sold: false, full: false },
    { kind: 'pack', slot_type: 'pack', pool: null, discount: 0, id: 'PackA', price: 9, full_price: 9, locked: true, sold: false, full: false },
  ] },
  ...o,
});

beforeEach(() => void vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.agenticComplex;
});

type Answer = { status: number; body: unknown; error?: { code: string } };

/** The page without the game's art; agentd answers GET with `answer.table` and each POST with `reply` (or that table). */
async function mount(table: WireGame | CardRoom, reply?: Answer) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  vi.stubGlobal('fetch', async () => new Response(null, { status: 404 }));
  const listeners: Array<(e: StreamEvent) => void> = [];
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation((cb) => {
    listeners.push(cb);
    return () => {};
  });
  const answer = { table };
  const request = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method) =>
    (method === 'GET' || !reply ? { status: 200, body: { game: answer.table } } : reply) as never);
  window.agenticComplex = bridge;
  render(<CardsRoot />);
  await settle();
  return {
    answer,
    request,
    posted: () => request.mock.calls.filter(([method]) => method === 'POST').map(([, path, body]) => [path.replace('/play/blackjack/', ''), body]),
    feed: async () => {
      act(() => listeners.forEach((cb) => cb({ event: 'blackjack', id: null, data: '{}' })));
      await settle();
    },
  };
}

const later = (ms: number) => act(async () => void await vi.advanceTimersByTimeAsync(ms));
const settle = () => later(30);
const press = async (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }));
  await settle();
};

describe('CardsRoot', () => {
  it("fans the user's whole deck and offers no draw while the game opens", async () => {
    const deck = [2, 3, 4, 5, 6].map((rank) => card(rank));
    await mount(game({ round: 1, turn: 1, legal_actions: [], reveal_left_s: 5, sides: { user: { ...side, deck }, character: side } }));
    expect(within(screen.getByRole('list', { name: '你的手牌' })).getAllByRole('listitem')).toHaveLength(5);
    expect(screen.queryByRole('button', { name: '抽牌' })).toBeNull();
    expect(screen.queryByRole('button', { name: '停牌' })).toBeNull();
    // Nobody has drawn yet.
    fireEvent.click(screen.getByRole('button', { name: '祀的玩家信息' }));
    fireEvent.click(screen.getByRole('tab', { name: '手牌' }));
    expect(within(screen.getByRole('tabpanel')).queryByText(/黑桃/)).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: '牌库' }));
    expect(within(screen.getByRole('tabpanel')).queryAllByAltText(/^本轮/)).toEqual([]);
  });

  it('keeps the table as it was while the choices of a step show, then moves the cards', async () => {
    const { answer, feed } = await mount(game());
    const fan = () => within(screen.getByRole('list', { name: '你的手牌' })).getAllByRole('listitem');
    answer.table = game({ decide_s: 0.2, events: [{ type: 'draw', side: 'user', forced: false }],
      sides: { user: { ...side, hand: [...side.hand, card(2)], points: 15 }, character: side } });
    await feed();
    expect(screen.getByText('全员决策完成，即将发牌')).toBeTruthy();
    expect(fan()).toHaveLength(2);
    await later(250);
    expect(fan()).toHaveLength(3);
    expect(screen.getByText('+2')).toBeTruthy();
  });

  it('waits for the choices of a step once, whatever is read meanwhile, takes nothing until then, and keeps its time out of the summary', async () => {
    const { answer, feed, posted } = await mount(game({ pending: { kind: 'peek', offer: [card(2), card(3), card(4)] } }));
    await press('黑桃 2');
    const round = (left: number) => game({ phase: 'round_over', legal_actions: [], round_winner: 'user', decide_s: 0.4, events: [{ type: 'stand', side: 'user' }], settle_shown_s: 6.9, settle_left_s: left });
    const summary = () => screen.queryByRole('region', { name: '2轮点数小结' });
    answer.table = round(7.4);
    await feed();
    await press('确认选择');
    expect(posted()).toEqual([]);
    await later(200);
    answer.table = round(7.15);
    await feed();
    await later(220);
    expect(screen.queryByRole('button', { name: '确认选择' }), 'the step shows 0.4 s after it came').toBeNull();
    expect(summary()).toBeNull();
    await later(170);
    expect(summary(), 'and its summary 0.5 s after it came').not.toBeNull();
  });

  it('keeps the keys of a step off until the table it led to is there, when a newer read has taken the place of its answer', async () => {
    const { feed, request } = await mount(game());
    const late: Array<() => void> = [];
    const reply = (table: WireGame) => () => new Promise((r) => late.push(() => r({ status: 200, body: { game: table } } as never)));
    request.mockImplementationOnce(reply(game({ legal_actions: ['advance'] })) as never).mockImplementationOnce(reply(game({ legal_actions: ['advance'] })) as never);
    await press('停牌');
    await feed();
    late[0]!();
    await settle();
    expect(screen.getByRole('button', { name: '抽牌' }).getAttribute('aria-disabled')).toBe('true');
    late[1]!();
    await settle();
    expect(screen.queryByRole('button', { name: '抽牌' })).toBeNull();
  });

  it('closes the tutorial and the details once the summary comes', async () => {
    const { answer, feed } = await mount(game());
    await press('玩法说明');
    const over: Partial<WireGame> = { phase: 'round_over', legal_actions: [], round_winner: 'user' };
    answer.table = game({ ...over, settle_left_s: 7.1 });
    await feed();
    expect(screen.queryByRole('dialog')).toBeNull();
    await press('祀的玩家信息');
    expect(screen.getByRole('dialog')).toBeTruthy();
    await later(200);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('tells every report before the summary that ends the round goes', async () => {
    const events = [1, 2, 3, 4, 5].map((n) => ({ type: 'relic', side: 'user', relic: `R${n}`, effects: [{ type: 'gold', value: n }] })) as WireGame['events'];
    await mount(game({ phase: 'round_over', legal_actions: [], settle_left_s: 8.5, events }));
    for (let ms = 0; ms < 8000; ms += 100) await later(100);
    expect(screen.getByRole('status', { name: '巫术祝福效果触发' }).textContent).toContain('+5');
  });

  it("opens a side's deck from the count on it, and drags a selection across the hand", async () => {
    await mount(game());
    await press('祀的牌库，2 张');
    expect(screen.getByRole('tab', { name: '牌库' }).getAttribute('aria-selected')).toBe('true');
    cleanup();
    await mount(trick({ turn: 0, hints: [] }));
    const cards = () => within(screen.getByRole('list', { name: '你的手牌' })).getAllByRole('button');
    fireEvent.pointerDown(cards()[0]!, { button: 0, buttons: 1 });
    fireEvent.pointerEnter(cards()[1]!, { buttons: 1 });
    fireEvent.pointerEnter(cards()[2]!, { buttons: 1 });
    expect(cards().map((c) => c.getAttribute('aria-pressed'))).toEqual(['true', 'true', 'true']);
    fireEvent.pointerUp(window);
    fireEvent.pointerDown(cards()[0]!, { button: 0, buttons: 1 });
    fireEvent.pointerUp(window);
    // A press begun beside the hand.
    fireEvent.pointerEnter(cards()[1]!, { buttons: 1 });
    expect(cards().map((c) => c.getAttribute('aria-pressed'))).toEqual(['false', 'true', 'true']);
  });

  it('names the start of a Dou Dizhu deal once, not again after two passes', async () => {
    const row = (seat: number, action: 'call' | 'decline' | 'play' | 'pass') => ({ seat, action, cards: action === 'play' ? [4] : [] });
    const { answer, feed } = await mount(trick({ history: [row(0, 'call'), row(1, 'decline'), row(2, 'decline')] }));
    expect(screen.queryByText('对局开始')).not.toBeNull();
    answer.table = trick({ revision: 12, lead: 0, target: [4], history: [row(0, 'play'), row(1, 'pass'), row(2, 'pass')] });
    await feed();
    expect(screen.queryByText('对局开始')).toBeNull();
  });

  it("shows a Dou Dizhu seat's side and its way to win from its plate", async () => {
    await mount(trick());
    await press('祀的玩家信息');
    const info = screen.getByRole('dialog', { name: '祀' });
    expect(within(info).getByText('拓荒者')).toBeTruthy();
    expect(within(info).getByText('手牌 2 张')).toBeTruthy();
  });

  it("folds a choice away to look at the table, and reports another's relic", async () => {
    const pending = { kind: 'peek' as const, offer: [card(2), card(3), card(4)] };
    await mount(game({ pending, events: [{ type: 'relic', side: 'character', relic: 'R1', effects: [] }] }));
    await press('收起');
    expect(screen.queryByRole('dialog', { name: /选择卡牌/ })).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '展开' }));
    act(() => (document.activeElement as HTMLElement).blur());
    expect(fireEvent.keyDown(document.body, { key: 'Tab' }), 'Tab is free').toBe(true);
    await press('展开');
    expect(screen.getByRole('dialog', { name: /选择卡牌/ }).contains(document.activeElement)).toBe(true);
    cleanup();
    await mount(game({ events: [{ type: 'relic', side: 'character', relic: 'R1', effects: [] }] }));
    expect(screen.getByRole('status', { name: '巫术祝福效果触发' }).textContent).toContain('祀');
  });

  it("tells what a drawn enhance did with the card as it came, and counts its gold", async () => {
    const enhanced = { ...card(4), enh: 'gold' as const };
    await mount(game({ events: [
      { type: 'enhanced', side: 'character', card: enhanced, effects: [{ type: 'gold', value: 5 }] },
      { type: 'gold', side: 'user', delta: 5, reason: 'gold_card' },
    ] }));
    const report = screen.getByRole('status', { name: '巫术祝福效果触发' });
    expect(report.textContent).toContain('巫术金块 +5');
    expect(report.textContent).toContain('黑桃 4');
  });

  it('asks for the players and the difficulty of twenty-one, and plays the next game with the same', async () => {
    const { posted, answer, feed } = await mount({ mode: 'lobby', phase: 'lobby', revision: 1, seated: true });
    await press('21 点');
    await press('2 人');
    expect(screen.getByRole('button', { name: '2 人' }).getAttribute('aria-pressed')).toBe('true');
    await press('4 人');
    await press('返回');
    await press('21 点');
    await press('4 人');
    await press('困难');
    await press('开始');
    answer.table = game({ level: 'hard', guests: [null, null], phase: 'game_over', winner: 'user', legal_actions: [] });
    await feed();
    await press('再来一局');
    expect(posted()).toEqual([['start', { players: 4, level: 'hard' }], ['start', { players: 4, level: 'hard' }]]);
  });

  it('lets the user choose a game, or leave, while she still sits down, and start it once she sits', async () => {
    const { posted, answer, feed } = await mount({ mode: 'lobby', phase: 'lobby', revision: 1, seated: false });
    await press('21 点');
    await press('3 人');
    const start = () => screen.getByRole('button', { name: '开始' });
    expect([start().getAttribute('aria-disabled'), start().title]).toEqual(['true', '角色入座后即可开始']);
    await press('开始');
    expect(posted()).toEqual([]);
    answer.table = { mode: 'lobby', phase: 'lobby', revision: 1, seated: true };
    await feed();
    expect(start().getAttribute('aria-disabled')).toBeNull();
    await press('开始');
    expect(posted()).toEqual([['start', { players: 3, level: 'easy' }]]);
    cleanup();
    const early = await mount({ mode: 'lobby', phase: 'lobby', revision: 1, seated: false });
    await press('离场');
    expect(early.posted()).toEqual([['leave', undefined]]);
  });

  it('asks how hard a landlord game should be, and deals the next one as hard', async () => {
    const { posted, answer, feed } = await mount({ mode: 'lobby', phase: 'lobby', revision: 1, seated: true });
    await press('斗地主');
    answer.table = trick({ level: 'hard', phase: 'bid', landlord: null });
    await press('困难');
    await press('开始');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: '夺权' })).toBeTruthy();
    answer.table = trick({ level: 'hard', phase: 'game_over', winner: 0, counts: [0, 2, 3], hand: [], hints: [] });
    await feed();
    await press('再来一局');
    expect(posted()).toEqual([['/play/landlord/start', { level: 'hard' }], ['/play/landlord/start', { level: 'hard' }]]);
  });

  const trick = (o: Partial<Extract<CardRoom, { mode: 'landlord' }>> = {}): CardRoom => ({ mode: 'landlord', level: 'easy', phase: 'trick', deal: 1, revision: 9, turn: 0, landlord: 0,
    bidder: 0, guests: [null], kitty: [0, 1, 52], hand: [52, 1, 0], counts: [3, 2, 3], winner: null, lead: null, target: [], history: [], playable: true, hints: [[0, 1]], ...o });

  it('plays the physical cards selected by a hint on the current deal', async () => {
    const { posted } = await mount(trick());
    await press('提示');
    await press('出牌');
    expect(posted()).toEqual([['/play/landlord/act', { action: 'play', revision: 9, cards: [0, 1] }]]);
  });

  it('steps from the selected hint to the next one and round again, and from any other selection to the first', async () => {
    await mount(trick({ hints: [[0], [52], [0, 1]] }));
    const held = () => within(screen.getByRole('list', { name: '你的手牌' })).getAllByRole('button', { pressed: true }).map((b) => b.textContent);
    const seen = [];
    for (let i = 0; i < 4; ++i) {
      await press('提示');
      seen.push(held());
    }
    expect(seen).toEqual([['黑桃 3'], ['小王'], ['红桃 3', '黑桃 3'], ['黑桃 3']]);
    await press('红桃 3');
    await press('黑桃 3');
    await press('提示');
    expect(held()).toEqual(['黑桃 3']);
  });

  it.each([['plane_single', '飞机带单'], ['plane_pair', '飞机带对'], ['triple_single', null]] as const)('announces the plays the game does (%s)', async (kind, name) => {
    await mount(trick({ lead: 2, target: [0, 1, 2], history: [{ seat: 2, action: 'play', cards: [0, 1, 2], kind }] }));
    expect(screen.queryByText('飞机带单') ?? screen.queryByText('飞机带对')).toEqual(name && screen.getByText(name));
  });

  it('lets the user break up a bomb that no hint offers, and says when nothing can be played', async () => {
    const { answer, feed } = await mount(trick({ hints: [], playable: true, lead: 1, target: [4] }));
    expect(screen.queryByRole('button', { name: '提示' })).toBeNull();
    expect(screen.getByRole('button', { name: '出牌' })).toBeTruthy();
    expect(screen.queryByText('无牌可出')).toBeNull();
    answer.table = trick({ hints: [], playable: false, lead: 1, target: [4], revision: 10 });
    await feed();
    expect(screen.getByRole('button', { name: '出牌' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('button', { name: '放弃' })).toBeTruthy();
    expect(screen.getByText('无牌可出')).toBeTruthy();
    answer.table = trick({ turn: 1, revision: 11 });
    await feed();
    expect(screen.getByRole('status').textContent).toContain('拓荒者 · 祀先出牌');
  });

  it('opens the list of combos over the game and goes back to it', async () => {
    await mount(trick());
    await press('牌型表');
    const list = screen.getByRole('dialog', { name: '牌型表' });
    expect(within(list).getAllByRole('heading', { level: 4 }).map((h) => h.textContent)).toContain('王炸');
    await press('关闭');
    expect(screen.queryByRole('dialog')).toBeNull();
    await press('提示');
  });

  it('says why cards were refused, with nothing to retry', async () => {
    await mount(trick(), { status: 409, body: {}, error: { code: 'cannot_beat' } });
    await press('提示');
    await press('出牌');
    expect(screen.getByRole('alert').textContent).toBe('选择的牌型小于上家，无法出牌');
  });

  it('plays a key press and shows the settled round; without the game art the hand reads in words', async () => {
    const round = game({ phase: 'round_over', legal_actions: [], round_winner: 'user', settle_left_s: 6.9, settle_count_s: 3.9,
      sides: { user: { ...side, stood: true, points: 20 }, character: { ...side, busted: true, points: 24, hp: 8, hp_lost: 2 } } });
    const { posted } = await mount(game(), { status: 200, body: { game: round } });
    expect(within(screen.getByRole('list', { name: '你的手牌' })).getAllByRole('listitem').map((li) => li.firstElementChild!.textContent)).toEqual(['黑桃 9', '红桃 4']);
    await press('停牌');
    expect(posted()).toEqual([['act', { action: 'stand' }]]);
    expect(screen.getByRole('status').textContent).toContain('本轮你获胜，角色扣除 2 萝卜点。');
  });

  it('leaves the settled cards open on the table before the summary covers them', async () => {
    const over: Partial<WireGame> = { phase: 'game_over', legal_actions: [], round_winner: 'user', winner: 'user' };
    const { answer, feed } = await mount(game({ ...over, settle_left_s: 7.4 }));
    expect(screen.queryByRole('region', { name: '2轮点数小结' })).toBeNull();
    expect(screen.queryByRole('button', { name: '再来一局' })).toBeNull();
    answer.table = game({ ...over, settle_left_s: 6.9 });
    await feed();
    expect(screen.getByRole('region', { name: '2轮点数小结' })).toBeTruthy();
  });

  it('counts the time the choices showed as part of the wait for the summary', async () => {
    const { answer, feed } = await mount(game());
    answer.table = game({ phase: 'round_over', legal_actions: [], round_winner: 'user', decide_s: 0.3, settle_left_s: 7.2,
      events: [{ type: 'stand', side: 'user' }] });
    await feed();
    expect(screen.queryByRole('region', { name: '2轮点数小结' })).toBeNull();
    await later(400);
    expect(screen.getByRole('region', { name: '2轮点数小结' })).toBeTruthy();
  });

  it('says why a refused step failed and shows the table as agentd has it now', async () => {
    const { answer } = await mount(game(), { status: 409, body: {}, error: { code: 'illegal_action' } });
    answer.table = game({ legal_actions: ['advance'] });
    await press('抽牌');
    expect(screen.getByRole('status').textContent).toBe('当前无法执行此操作，已重新同步牌桌状态。');
    expect(screen.queryByRole('button', { name: '抽牌' })).toBeNull();
  });

  it.each(['read', 'step'])('a %s answered after a newer read does not bring the old table back', async (kind) => {
    const { answer, feed, request } = await mount(game());
    let late = () => {};
    request.mockImplementationOnce(() => new Promise((r) => { late = () => r({ status: 200, body: { game: game() } } as never); }));
    await (kind === 'read' ? feed() : press('停牌'));
    answer.table = game({ legal_actions: ['advance'] });
    await feed();
    late();
    await settle();
    expect(screen.queryByRole('button', { name: '抽牌' })).toBeNull();
  });

  it('offers 重试 in place of the game keys while a read has failed', async () => {
    const { feed, request } = await mount(game());
    request.mockImplementationOnce(async () => ({ status: 500, body: {}, error: { code: 'internal_error' } }) as never);
    await feed();
    expect(screen.queryByRole('button', { name: '抽牌' })).toBeNull();
    await press('重试');
    expect(screen.getByRole('button', { name: '抽牌' })).toBeTruthy();
  });

  it('asks before 离场 drops a game still being played, and forgets the question once the game is over', async () => {
    const { posted, answer, feed } = await mount(game());
    const ask = () => screen.queryByRole('dialog', { name: '本局游戏还未结束，离场后无法再次回到该对局，是否确认离场？' });
    await press('离场');
    fireEvent.click(within(ask()!).getByRole('button', { name: /继续打牌/ }));
    expect(ask()).toBeNull();
    await press('离场');
    for (const next of [game({ phase: 'game_over', winner: 'user', legal_actions: [] }), game()]) {
      answer.table = next;
      await feed();
      expect(ask()).toBeNull();
    }
    expect(posted()).toEqual([]);
    await press('离场');
    fireEvent.click(within(ask()!).getByRole('button', { name: '离场' }));
    await settle();
    expect(posted()).toEqual([['leave', undefined]]);
  });

  it('asks for a new pick once a refresh has put other goods on the shelf', async () => {
    const { answer, feed } = await mount(shopGame());
    await press('巫术祝福，3 巫术金块');
    expect(screen.getByRole('button', { name: '购买' })).toBeTruthy();
    await press('刷新，1 巫术金块');
    answer.table = shopGame();
    await feed();
    expect(screen.queryByRole('button', { name: '购买' })).toBeNull();
  });

  it("ranks every side on a sheet over the game's end", async () => {
    await mount(game({ phase: 'game_over', legal_actions: [], winner: 'user', user_place: 1, places: { user: 1, character: 2 } }));
    await press('排名详情');
    const sheet = screen.getByRole('dialog', { name: '排名详情' });
    expect(sheet.textContent).toContain('第 1 名');
    expect(sheet.textContent).toContain('第 2 名');
  });

  it('offers 重试 over the last summary, and 离场 in the lobby, while a read has failed', async () => {
    const summary = await mount(game({ phase: 'game_over', legal_actions: [], round_winner: 'user', winner: 'user', settle_left_s: 6.9 }));
    summary.request.mockRejectedValueOnce(new Error('offline'));
    await summary.feed();
    summary.answer.table = game({ phase: 'game_over', legal_actions: [], round_winner: 'user', winner: 'user', user_place: 1 });
    await press('重试');
    expect(screen.queryByRole('button', { name: '重试' })).toBeNull();
    cleanup();
    const lobby = await mount({ mode: 'lobby', phase: 'lobby', revision: 1, seated: true });
    lobby.request.mockRejectedValueOnce(new Error('offline'));
    await lobby.feed();
    expect(screen.getByRole('button', { name: '21 点' }).getAttribute('aria-disabled')).toBe('true');
    await press('离场');
    expect(lobby.posted()).toEqual([['leave', undefined]]);
  });

  it('sells nothing from a shelf that a failed read left out of date, and offers 重试', async () => {
    const { feed, request, posted } = await mount(shopGame());
    await press('巫术祝福，3 巫术金块');
    request.mockImplementationOnce(async () => ({ status: 500, body: {}, error: { code: 'internal_error' } }) as never);
    await feed();
    fireEvent.click(screen.getByRole('button', { name: '购买' }));
    await settle();
    expect(posted()).toEqual([]);
    await press('重试');
    await press('购买');
    expect(posted()).toEqual([['shop', { action: 'buy', slot: 0 }]]);
  });

  it('closes the list of combos of a deal that has ended, so its result shows', async () => {
    const { answer, feed } = await mount(trick());
    await press('牌型表');
    answer.table = trick({ phase: 'game_over', winner: 0, counts: [0, 2, 3], hand: [] });
    await feed();
    expect(screen.queryByText(/每人 17 张/)).toBeNull();
    expect(screen.getByText('军阀胜利')).toBeTruthy();
  });

  it('buys only the picked good the user can pay for, and refreshes, locks and finishes the shop', async () => {
    const { posted } = await mount(shopGame());
    await press('卡包，9 巫术金块');
    await press('巫术金块不足');
    expect(posted()).toEqual([]);
    for (const name of ['巫术祝福，3 巫术金块', '购买', '刷新，1 巫术金块', '锁定 巫术祝福', '结束购买']) await press(name);
    expect(posted().map(([, body]) => body)).toEqual([{ action: 'buy', slot: 0 }, { action: 'refresh' }, { action: 'lock', slot: 0 }, { action: 'finish' }]);
  });

  it('drops the picked good when a refresh brings it again at another price', async () => {
    const { answer, feed } = await mount(shopGame());
    await press('巫术祝福，3 巫术金块');
    const table = shopGame();
    table.shop!.slots[0]!.price = 5;
    answer.table = table;
    await feed();
    expect(screen.getByRole('button', { name: '巫术祝福，5 巫术金块' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('answers a card pack with the picked card, or none', async () => {
    const { posted } = await mount(shopGame({ pending: { kind: 'pack', pack: 'EnhancedCardPack', offer: [card(2), card(7, 'hearts'), card(12, 'clubs')] } }));
    for (const name of ['红桃 7', '确认选择', '放弃']) await press(name);
    expect(posted().map(([, body]) => body)).toEqual([{ action: 'pick', choice: 1 }, { action: 'pick', choice: null }]);
  });

  it('keeps turn phase and hides opponent-wait status while a pending choice awaits the user in a group match', async () => {
    await mount(game({
      phase: 'play',
      legal_actions: [],
      sides: { user: side, character: side, guest1: side },
      pending: { kind: 'peek', offer: [card(2), card(3), card(4)] },
    }));
    const root = document.querySelector('[data-surface-root="cards"]')!;
    expect(root.getAttribute('data-phase')).toBe('turn');
    expect(root.getAttribute('data-status')).toBe('turn');
    expect(screen.queryByText('等待其他玩家行动')).toBeNull();
  });
});
