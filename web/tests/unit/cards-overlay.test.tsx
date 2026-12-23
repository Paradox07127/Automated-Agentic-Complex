import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { CardsSeat, StreamEvent } from '../../src/bridge';
import type { WireCard, WireGame, WireSide } from '../../src/surfaces/desktop/cards/api';
import { Avatar } from '../../src/surfaces/desktop/cards/Avatar';
import { readFace2d } from '../../src/surfaces/desktop/cards/gameUi';
import { tableOf } from '../../src/surfaces/desktop/cards/table';
import { CardsRoot } from '../../src/surfaces/desktop/CardsRoot';
import { isDisabled } from './dom';

const card = (rank: number, suit: WireCard['suit'] = 'spades'): WireCard => ({ rank, suit, face_up: true });

function game(o: Partial<WireGame> & { user?: Partial<WireGame['sides']['user']>; character?: Partial<WireGame['sides']['character']> } = {}): WireGame {
  const side: WireSide = {
    hand: [card(9), card(4, 'hearts')], points: 13, score_cap: 21, base_cap: 21, extra_points: 0, base_extra: 0, busted: false, stood: false, timed_out: false, hp: 10,
    hp_lost: 0, deck_count: 8, deck: [card(9), card(4, 'hearts')], gold: 0, relics: [], relics_used: 0, relic_slots: 4, slotless_relics: ['R95', 'R96', 'R98', 'R99'], ready: false, bust_pct: 0, pick_tip: 'bust', remaining: [],
  };
  const { user, character, ...rest } = o;
  return {
    round: 2, turn: 3, phase: 'play', dealer: 'user', to_move: 'user', legal_actions: ['hit', 'stand'], choice_s: 15, choice_left_s: 12, max_hp: 10,
    hp_at_stake: 2, sides: { user: { ...side, ...user }, character: { ...side, ...character } }, round_winner: null, winner: null, events: [],
    ...rest,
  };
}

const ROUND = game({
  phase: 'round_over', to_move: null, legal_actions: [], round_winner: 'user', choice_left_s: null, settle_left_s: 6.9, settle_count_s: 3.9,
  user: { stood: true, points: 20 }, character: { busted: true, points: 24, hp: 8, hp_lost: 2 },
  events: [{ type: 'round_end', winner: 'user', hp_loss: { character: 2 } }],
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete window.agenticComplex;
});

const SEAT: CardsSeat = { head: { x: 1040, y: 415, width: 110, height: 140 }, hand: { x: 932, y: 760, width: 313, height: 66 } };

/** A tiny synthetic image named `name`. */
const png = (name: string) => `data:image/png;name=${name},`;

/** The app's game art: face2d.json and shop/catalogue.json under game-ui/cardtable/. */
interface GameArt {
  face2d: unknown;
  catalogue?: unknown;
}

/** The stack bridge with agentd answering GET with `table` (or what `answer.table` holds then) and each POST with `reply` (or
 *  `table`); native places her at `seat`, or never with null; the origin serves `art`, or none. As on the real overlay, no
 *  desktop state comes. `feed` sends a /feed event to the page. */
function mount(table: WireGame | null, reply?: { status: number; body: unknown }, seat: CardsSeat | null = SEAT, art: GameArt | null = null, her?: { head: string; portrait: string }) {
  const bridge = createFakeBridge({ surface: 'stack', still: true });
  if (her) {
    const list = bridge.character.list.bind(bridge.character);
    vi.spyOn(bridge.character, 'list').mockImplementation(async () => (await list()).map((c) => (c.active ? { ...c, ...her } : c)));
  }
  const served: Record<string, unknown> = art ? { '/game-ui/cardtable/face2d.json': art.face2d, '/game-ui/cardtable/shop/catalogue.json': art.catalogue } : {};
  vi.stubGlobal('fetch', async (url: string) => {
    const body = served[new URL(url).pathname];
    // A string is served as it is, so a test can send a body that is not JSON.
    return body === undefined ? new Response(null, { status: 404 }) : typeof body === 'string' ? new Response(body) : Response.json(body);
  });
  vi.spyOn(bridge.cards, 'onSeat').mockImplementation((cb) => {
    if (seat) cb(seat);
    return () => {};
  });
  vi.spyOn(bridge.desktop, 'onState').mockImplementation(() => () => {});
  const listeners: Array<(e: StreamEvent) => void> = [];
  vi.spyOn(bridge.feed, 'subscribe').mockImplementation((cb) => {
    listeners.push(cb);
    return () => {};
  });
  const answer = { table };
  const paths: string[] = [];
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path) => {
    paths.push(`${method} ${path}`);
    const res = method === 'GET' || !reply ? { status: 200, body: { game: answer.table } } : reply;
    const code = (res.body as { error?: string } | null)?.error;
    return { ...res, ...(code ? { error: { code } } : {}) } as never;
  });
  const regions = vi.spyOn(bridge.window, 'setInteractiveRegions');
  window.agenticComplex = bridge;
  const { container } = render(<CardsRoot />);
  const feed = (event: string) => act(() => listeners.forEach((cb) => cb({ event, id: null, data: '{"seq": 1, "cause": "timeout"}' })));
  return { container, paths, regions, answer, feed };
}

const settle = () => act(async () => new Promise((r) => setTimeout(r, 30)));
/** The table's keys, not the plates. */
const keyNames = () => [...(screen.queryByRole('region', { name: '牌桌' })?.querySelectorAll('button[data-key]') ?? [])].map((b) => b.textContent);

describe('CardsRoot', () => {
  it('sends a key press to agentd and shows the settled round with no key of its own: agentd moves on by itself', async () => {
    const { paths } = mount(game(), { status: 200, body: { game: ROUND } });
    await settle();
    fireEvent.click(screen.getByRole('button', { name: '停牌' }));
    await settle();
    expect(paths).toEqual(['GET /play/blackjack', 'POST /play/blackjack/act']);
    expect(screen.getByRole('status').textContent).toContain('本轮你获胜，角色扣除 2 萝卜点。');
    expect(screen.getByRole('status').hasAttribute('data-settled')).toBe(true);
    expect(keyNames()).toEqual(['离场']);
  });

  it('draws no card art of its own when face2d.json does not read: it says so and names each card in words', async () => {
    const { container } = mount(game(), undefined, SEAT, { face2d: { size: [206, 288], face: png('face') } });
    await settle();
    const hand = screen.getByRole('list', { name: '你的手牌' });
    expect(hand.querySelector('svg, img')).toBeNull();
    expect([...hand.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['黑桃 9', '红桃 4']);
    expect(screen.getByText('当前应用未包含牌面素材，手牌将以文字形式显示。')).toBeTruthy();
    const exit = screen.getByRole('button', { name: '离场' }).querySelector('img');
    expect(exit?.getAttribute('src')).toBe('http://localhost:3000/game-ui/cardtable/hud/deco_mainhud_exit_icon.png');
    expect((container.firstElementChild as HTMLElement).style.getPropertyValue('--deco_card_game_hud_232')).toBe('url("http://localhost:3000/game-ui/cardtable/hud/deco_card_game_hud_232.png")');
  });

  it('without the game art marks the table for its own dark plates and draws the penalty banner\'s warning sign itself; with it keeps the game\'s', async () => {
    const warnOf = () => screen.getByText('本轮失败惩罚').parentElement?.firstElementChild;
    const { container } = mount(game());
    await settle();
    expect((container.firstElementChild as HTMLElement).dataset.art).toBe('missing');
    expect(warnOf()?.querySelector('[data-icon="warn"]')).not.toBeNull();
    expect(warnOf()?.querySelector('img')).toBeNull();
    cleanup();
    const art = mount(game(), undefined, SEAT, FACES);
    await settle();
    expect((art.container.firstElementChild as HTMLElement).dataset.art).toBeUndefined();
    expect(warnOf()?.querySelector('img')?.getAttribute('src')).toBe('http://localhost:3000/game-ui/cardtable/hud/deco_card_game_hud_type_2.png');
    expect(warnOf()?.querySelector('[data-icon]')).toBeNull();
  });

  it('reads the table again at each step agentd announces, such as a choice that ran out of time', async () => {
    const { paths, answer, feed } = mount(game());
    await settle();
    answer.table = game({ to_move: 'character', legal_actions: ['advance'], choice_left_s: null, user: { stood: true, timed_out: true }, events: [{ type: 'stand', side: 'user', timeout: true }] });
    feed('station');
    await settle();
    expect(paths).toEqual(['GET /play/blackjack']);
    feed('blackjack');
    await settle();
    expect(paths).toEqual(['GET /play/blackjack', 'GET /play/blackjack']);
    expect(screen.getByRole('status').textContent).toContain('决策超时，已自动停牌；等待角色行动。');
    expect(keyNames()).toEqual(['继续', '离场']);
  });

  it('says why a refused step failed and reads the table again', async () => {
    const { paths } = mount(game(), { status: 409, body: { error: 'illegal_action' } });
    await settle();
    fireEvent.click(screen.getByRole('button', { name: '抽牌' }));
    await settle();
    expect(screen.getByRole('status').textContent).toBe('当前无法执行此操作，已重新同步牌桌状态。');
    expect(paths).toEqual(['GET /play/blackjack', 'POST /play/blackjack/act', 'GET /play/blackjack']);
  });

  it('asks before 离场 drops a game still being played, and forgets the question once the game is over', async () => {
    const { paths, answer, feed } = mount(game());
    await settle();
    fireEvent.click(screen.getByRole('button', { name: '离场' }));
    const ask = () => screen.queryByRole('dialog', { name: '这一局还没打完，确定离场？' });
    fireEvent.click(within(ask()!).getByRole('button', { name: /继续打牌/ }));
    expect(ask()).toBeNull();
    expect(paths).toEqual(['GET /play/blackjack']);
    fireEvent.click(screen.getByRole('button', { name: '离场' }));
    const playing = answer.table;
    for (const next of [game({ phase: 'game_over', winner: 'user', to_move: null, legal_actions: [], choice_left_s: null }), playing]) {
      answer.table = next;
      feed('blackjack');
      await settle();
      expect(ask()).toBeNull();
    }
    fireEvent.click(screen.getByRole('button', { name: '离场' }));
    fireEvent.click(within(ask()!).getByRole('button', { name: '离场' }));
    await settle();
    expect(paths.at(-1)).toBe('POST /play/blackjack/leave');
    expect(ask()).toBeNull();
  });
});

/** A tiny synthetic shop catalogue (shop/catalogue.json). */
const ICON = (n: string) => png(`icon_${n}`);
const CATALOGUE = {
  relics: [{ id: 'R1', name: 'Relic one', description: 'Cap up', icon: ICON('r1') }, { id: 'R2', name: 'Relic two', description: 'Free', extra: true }],
  goods: [{ id: 'PackA', name: 'Pack A', description: 'Three cards', icon: ICON('pack') }, { id: 'ChangeA', name: 'Change A', description: 'Seven cards' }],
  enhances: [{ id: 'gold', name: 'Gilded', description: 'Pays when drawn', icon: ICON('gold') }],
  effect_types: { a: { type: 'cap', icon: ICON('cap') }, b: { type: 'gold', icon: ICON('coin') } },
  report: 'Fired line',
};
const FACES: GameArt = {
  face2d: {
    size: [206, 288], face: png('face'), back: png('back'),
    rank: Object.fromEntries(Array.from({ length: 13 }, (_, i) => [String(i + 1), png(`rank_${i + 1}`)])),
    suit: Object.fromEntries(['spades', 'hearts', 'diamonds', 'clubs'].map((s) => [s, Object.fromEntries(Array.from({ length: 13 }, (_, i) => [String(i + 1), png(`suit_${s}`)]))])),
    rank_color: { spades: [0, 0, 0, 1], hearts: [1, 0, 0, 1], diamonds: [1, 0, 0, 1], clubs: [0, 0, 0, 1] },
    styles: { gold: { front: { properties: { _BaseColorMap: { png: png('gold_face') }, _BaseColor: [1, 0.96, 0.66, 1] } }, back: { properties: { _BaseColorMap: { png: png('gold_back') } } } } },
  },
  catalogue: CATALOGUE,
};
const shopGame = (o: Partial<WireGame> = {}) => game({
  phase: 'shop', to_move: null, legal_actions: [], choice_left_s: null, shop_s: 90, shop_left_s: 61,
  user: { hand: [], gold: 5, relics: ['R1', 'R2'], relics_used: 1, relic_slots: 4, extra_points: 2, deck: [card(1), card(5, 'hearts')], ready: false },
  character: { hand: [], gold: 9, relics: [], relic_slots: 4, deck: [card(2)], ready: true },
  shop: { refresh_cost: 1, pending: null, slots: [
    { kind: 'relic', id: 'R1', price: 3, full_price: 6, locked: false, sold: false, full: false },
    { kind: 'pack', id: 'PackA', price: 1, full_price: 1, locked: true, sold: false, full: false },
    { kind: 'change', id: 'ChangeA', price: 2, full_price: 2, locked: false, sold: true, full: false },
    { kind: 'relic', id: 'R9', price: 6, full_price: 6, locked: false, sold: false, full: false },
  ] },
  ...o,
});

describe('CardsRoot shop', () => {
  it('buys the picked good with the buy key, and refreshes, locks and finishes through POST /play/blackjack/shop', async () => {
    const posted: unknown[] = [];
    const { paths } = mount(shopGame(), { status: 200, body: { game: shopGame() } }, SEAT, FACES);
    const bridge = window.agenticComplex!;
    const request = bridge.agentd.request as unknown as { mock: { calls: unknown[][] } };
    await settle();
    expect(screen.getByRole('button', { name: '请选择商品' }).getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Relic one，3 巫术金块' }));
    fireEvent.click(screen.getByRole('button', { name: '购买' }));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: '刷新，1 巫术金块' }));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: '锁定 Relic one' }));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: '结束购买' }));
    await settle();
    for (const call of request.mock.calls) if (call[0] === 'POST') posted.push(call[2]);
    expect(paths.filter((p) => p.startsWith('POST'))).toEqual(Array(4).fill('POST /play/blackjack/shop'));
    expect(posted).toEqual([{ action: 'buy', slot: 0 }, { action: 'refresh' }, { action: 'lock', slot: 0 }, { action: 'finish' }]);
  });

  it('answers a pending card pack with the picked card, or none', async () => {
    const offer = [card(2), card(7, 'hearts'), { ...card(12, 'clubs'), enh: 'gold' as const }];
    const g = shopGame({ pending: { kind: 'pack', offer } });
    mount(g, { status: 200, body: { game: g } }, SEAT, FACES);
    const request = window.agenticComplex!.agentd.request as unknown as { mock: { calls: unknown[][] } };
    await settle();
    const pop = screen.getByRole('dialog', { name: '卡包' });
    const cards = pop.querySelectorAll('ol button');
    expect(screen.getByRole('button', { name: '刷新，1 巫术金块' }).closest('[inert]')).not.toBeNull();
    expect(document.activeElement).toBe(cards[0]);
    expect(cards).toHaveLength(3);
    expect(cards[2]!.querySelector('img')?.getAttribute('src')).toBe(png('gold_face'));
    fireEvent.click(cards[1]!);
    fireEvent.click(screen.getByRole('button', { name: '确认选择' }));
    await settle();
    fireEvent.click(screen.getByRole('button', { name: '放弃' }));
    await settle();
    expect(request.mock.calls.filter((c) => c[0] === 'POST').map((c) => c[2])).toEqual([{ action: 'pick', choice: 1 }, { action: 'pick', choice: null }]);
  });

  it('answers a card change with a deck card and an option, and turns off an option that would not change it', async () => {
    const deck = [card(1), card(5, 'hearts'), card(9, 'clubs')];
    const g = shopGame({ pending: { kind: 'change', change: 'ChangeA', cards: [1, 2], options: [{ type: 'suit', value: 'hearts' }, { type: 'enh', value: 'gold' }, { type: 'delete' }] } });
    g.sides.user.deck = deck;
    mount(g, { status: 200, body: { game: g } }, SEAT, FACES);
    const request = window.agenticComplex!.agentd.request as unknown as { mock: { calls: unknown[][] } };
    await settle();
    const pop = screen.getByRole('dialog', { name: '卡牌变化（3选1）' });
    const [hearts, clubs] = [...pop.querySelectorAll('ol button')];
    const [toHearts, gild] = within(pop).getAllByRole('radio');
    const confirm = within(pop).getByRole('button', { name: '确认选择' });
    fireEvent.click(clubs!);
    fireEvent.click(toHearts!);
    expect(isDisabled(confirm)).toBe(false);
    // Changing cards invalidates the suit choice. Switching back must not resurrect it.
    fireEvent.click(hearts!);
    expect(isDisabled(toHearts!)).toBe(true);
    expect(within(pop).queryByRole('radio', { checked: true })).toBeNull();
    expect(isDisabled(confirm)).toBe(true);
    fireEvent.click(confirm);
    fireEvent.click(clubs!);
    expect(within(pop).queryByRole('radio', { checked: true })).toBeNull();
    expect(isDisabled(confirm)).toBe(true);
    fireEvent.click(confirm);
    expect(request.mock.calls.filter((c) => c[0] === 'POST')).toHaveLength(0);
    fireEvent.click(hearts!);
    fireEvent.click(gild!);
    fireEvent.click(confirm);
    await settle();
    expect(request.mock.calls.filter((c) => c[0] === 'POST').map((c) => c[2])).toEqual([{ action: 'pick', choice: { card: 1, option: 1 } }]);
  });
});

describe('CardsRoot panels as the game\'s', () => {
  it('at the game\'s end shows 淘汰 and 胜负已分..., then the final settle with 1st, 前往大厅 and 再来一局', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    try {
      const over = game({
        phase: 'game_over', legal_actions: [], choice_left_s: null, settle_left_s: 3.5, settle_count_s: 3.9, winner: 'user', round_winner: 'user',
        user: { points: 19, stood: true, relics: ['R1'], deck: [card(3), card(9)] }, character: { points: 22, busted: true, hp: 0, hp_lost: 2 },
      });
      const { paths, answer, feed } = mount(over, { status: 200, body: { game: null } }, SEAT, FACES);
      await act(async () => vi.advanceTimersByTimeAsync(30));
      const summary = screen.getByRole('region', { name: '2轮点数小结' });
      const hers = summary.querySelector('li[data-who="character"]')!;
      expect(hers.getAttribute('data-state')).toBe('bustOut');
      expect(hers.querySelector('[data-block="out"]')?.textContent).toBe('淘汰');
      expect(summary.querySelector('footer')?.textContent).toBe('3胜负已分…');
      await act(async () => vi.advanceTimersByTimeAsync(5200));
      expect(screen.queryByRole('dialog', { name: '终局结算' })).toBeNull();  // agentd ends the summary, not the page
      answer.table = { ...over, settle_left_s: null };
      feed('blackjack');
      await act(async () => vi.advanceTimersByTimeAsync(30));
      const final = screen.getByRole('dialog', { name: '终局结算' });
      const leave = within(final).getByRole('button', { name: '前往大厅' });
      expect(document.activeElement).toBe(leave);
      expect(within(final).getByRole('button', { name: '再来一局' })).toBeTruthy();
      expect(final.textContent).toContain('巫数乱斗');
      expect(final.textContent).toContain('1st');
      expect(final.textContent).toContain('祝福一览');
      expect(final.textContent).toContain('卡牌一览');
      expect(screen.queryByRole('region', { name: '牌桌' })).toBeNull();
      fireEvent.click(leave);
      await act(async () => vi.advanceTimersByTimeAsync(30));
      expect(paths).toContain('POST /play/blackjack/leave');
    } finally {
      vi.useRealTimers();
    }
  });
});

type Answer = { status: number; body: unknown; error?: { code: string } };
/** The bridge's agentd request of the mounted page, to answer one call differently. */
const agentdRequest = () => window.agenticComplex!.agentd.request as unknown as { mockImplementationOnce: (f: () => Promise<Answer>) => void };
const READ_FAILED: Answer = { status: 500, body: { error: 'internal_error' }, error: { code: 'internal_error' } };

describe('CardsRoot HUD', () => {
  it('drops a failed table read once a later read succeeds, and shows no failure of a read older than one that succeeded', async () => {
    const { feed, container } = mount(game());
    await settle();
    agentdRequest().mockImplementationOnce(async () => READ_FAILED);
    feed('blackjack');
    await settle();
    expect(screen.getByRole('status').textContent).toContain('无法读取牌桌状态');
    feed('blackjack');
    await settle();
    expect(container.textContent).not.toContain('无法读取牌桌状态');
    expect(screen.getByRole('status').textContent).toContain('本轮失败惩罚×2');
    let fail: (a: Answer) => void = () => {};
    agentdRequest().mockImplementationOnce(() => new Promise<Answer>((r) => (fail = r)));
    feed('blackjack');
    feed('blackjack');
    await settle();
    await act(async () => fail(READ_FAILED));
    await settle();
    expect(container.textContent).not.toContain('无法读取牌桌状态');
  });

  it('offers 重试 in place of the game keys when a read after the first one fails, and reads again with it', async () => {
    const { feed, paths } = mount(game());
    await settle();
    agentdRequest().mockImplementationOnce(async () => READ_FAILED);
    feed('blackjack');
    await settle();
    expect(keyNames()).toEqual(['重试', '离场']);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await settle();
    // The failed read went through the one-off answer, which keeps no path.
    expect(paths).toEqual(['GET /play/blackjack', 'GET /play/blackjack']);
    expect(keyNames()).toEqual(['抽牌', '停牌', '离场']);
  });

  it('counts the choice down from the start again at each new table, though agentd gives the same seconds', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    try {
      const { answer, feed } = mount(game({ choice_left_s: 20 }));
      await act(async () => vi.advanceTimersByTimeAsync(30));
      const shown = () => screen.getByRole('timer').textContent;
      await act(async () => vi.advanceTimersByTimeAsync(12_000));
      expect(shown()).toBe('8');
      answer.table = game({ choice_left_s: 20, user: { hand: [card(9), card(4, 'hearts'), card(2)] } });
      feed('blackjack');
      await act(async () => vi.advanceTimersByTimeAsync(30));
      expect(shown()).toBe('20');
    } finally {
      vi.useRealTimers();
    }
  });

  it('says in words why a table read the bridge did not complete failed and what to do, never the raw error', async () => {
    const { feed } = mount(game());
    await settle();
    agentdRequest().mockImplementationOnce(async () => { throw new TypeError('ipc channel closed'); });
    feed('blackjack');
    await settle();
    expect(screen.getByRole('status').textContent).toContain('无法读取牌桌状态：应用未能完成该请求。请稍后重试或重新打开牌桌');
    expect(screen.getByRole('status').textContent).not.toContain('ipc channel closed');
  });

  it('closes a seat\'s details when a choice arrives, so the choice and its countdown show', async () => {
    const { answer, feed } = mount(shopGame(), undefined, SEAT, FACES);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: '你的玩家信息' }));
    expect(screen.getByRole('dialog', { name: '你的玩家信息' })).toBeTruthy();
    answer.table = shopGame({ pending: { kind: 'pack', offer: [card(2), card(7, 'hearts')] } });
    feed('blackjack');
    await settle();
    expect(screen.queryByRole('dialog', { name: '你的玩家信息' })).toBeNull();
    expect(screen.getByRole('dialog', { name: '卡包' })).toBeTruthy();
  });
});

it('opens the requested player tab, keeps focus inside and returns it on dismissal', async () => {
  mount(shopGame(), undefined, SEAT, FACES);
  await settle();
  const deck = screen.getByRole('button', { name: /牌库 .*打开玩家信息/ });
  deck.focus();
  fireEvent.click(deck);
  const info = screen.getByRole('dialog', { name: '你的玩家信息' });
  expect(deck.closest('[inert]')).not.toBeNull();
  expect(info.contains(document.activeElement)).toBe(true);
  expect(within(info).getByRole('tab', { name: '牌库', selected: true })).toBeTruthy();
  within(info).getByRole('tabpanel').scrollTop = 200;
  fireEvent.click(within(info).getByRole('tab', { name: '手牌' }));
  expect(screen.getByRole('tabpanel').scrollTop).toBe(0);
  fireEvent.click(info);
  expect(screen.queryByRole('dialog', { name: '你的玩家信息' })).toBeNull();
  expect(deck.closest('[inert]')).toBeNull();
  expect(document.activeElement).toBe(deck);
  const blessings = screen.getByRole('button', { name: /巫术祝福 .*打开玩家信息/ });
  blessings.focus();
  fireEvent.click(blessings);
  expect(screen.getByRole('tab', { name: '巫术祝福', selected: true })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '关闭' }));
  expect(document.activeElement).toBe(blessings);
});

it('closes the player info on Esc and keeps Tab inside it', async () => {
  mount(shopGame(), undefined, SEAT, FACES);
  await settle();
  const plate = screen.getByRole('button', { name: '你的玩家信息' });
  plate.focus();
  fireEvent.click(plate);
  const info = screen.getByRole('dialog', { name: '你的玩家信息' });
  const stops = [...info.querySelectorAll<HTMLElement>('button:not([disabled]), [tabindex]:not([tabindex="-1"])')];
  stops.at(-1)!.focus();
  fireEvent.keyDown(stops.at(-1)!, { key: 'Tab' });
  expect(document.activeElement).toBe(stops[0]);
  fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
  expect(screen.queryByRole('dialog', { name: '你的玩家信息' })).toBeNull();
  expect(document.activeElement).toBe(plate);
});

describe('CardsRoot reads what agentd sends', () => {
  it('names the enhance a relic gave a card in its report', async () => {
    mount(game({ events: [{ type: 'relic', side: 'user', relic: 'R1', effects: [{ type: 'enh', value: { ...card(7), enh: 'gold' } }] }] }), undefined, SEAT, FACES);
    await settle();
    expect(screen.getByRole('status', { name: '巫术祝福效果触发' }).textContent).toContain('卡牌已附加「Gilded」');
  });

  it('holds a relic\'s report while a choice panel is up and shows it once the choice is made', async () => {
    const events: WireGame['events'] = [{ type: 'relic', side: 'user', relic: 'R1', effects: [{ type: 'gold', value: 2 }] }];
    const { answer, feed } = mount(shopGame({ events, pending: { kind: 'pack', offer: [card(2), card(7, 'hearts')] } }), undefined, SEAT, FACES);
    await settle();
    expect(screen.getByRole('dialog', { name: '卡包' })).toBeTruthy();
    expect(screen.queryByRole('status', { name: '巫术祝福效果触发' })).toBeNull();
    answer.table = shopGame({ events });
    feed('blackjack');
    await settle();
    expect(screen.getByRole('status', { name: '巫术祝福效果触发' })).toBeTruthy();
  });

  it('shows the settlement\'s own gold in the summary, not the relic gold of the same step', async () => {
    mount(game({
      phase: 'round_over', to_move: null, legal_actions: [], round_winner: 'user', choice_left_s: null, settle_left_s: 6.9, settle_count_s: 3.9,
      user: { stood: true, points: 20, gold: 9 }, character: { busted: true, points: 24, hp: 8, hp_lost: 2 },
      events: [{ type: 'round_end', winner: 'user', hp_loss: { character: 2 } }, { type: 'gold', side: 'user', delta: 2, reason: 'relic' }, { type: 'gold', side: 'user', delta: 5, reason: 'settle' }],
    }), undefined, SEAT, FACES);
    await settle();
    const mine = screen.getByRole('region', { name: '2轮点数小结' }).querySelector('li[data-who="user"]')!;
    expect(mine.textContent).toContain('+5');
    expect(mine.textContent).not.toContain('+7');
  });

  it('lets the user buy a relic while agentd counts a free relic slot, without the art catalogue', async () => {
    const g = shopGame();
    g.sides.user = { ...g.sides.user, relics: ['R1', 'R2', 'R3', 'R4'], relics_used: 3, relic_slots: 4 };
    mount(g);
    await settle();
    const relic = screen.getAllByRole('button', { name: /巫术祝福，3 巫术金块/ })[0]!;
    expect(relic.closest('li')?.textContent).not.toContain('祝福已满');
    fireEvent.click(relic);
    expect(screen.getByRole('button', { name: '购买' }).getAttribute('aria-disabled')).toBeNull();
  });

  it('counts a relic agentd lists as slotless outside the regular slots, without the art catalogue', async () => {
    const g = shopGame();
    g.sides.user = { ...g.sides.user, relics: ['R1', 'R98'], relics_used: 1, relic_slots: 4 };
    mount(g);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: /巫术祝福 .*打开玩家信息/ }));
    const info = screen.getByRole('dialog', { name: '你的玩家信息' });
    expect(info.textContent).toContain('常规祝福 1/4');
    expect(info.textContent).toContain('附加祝福 1');
  });

  it('shows the lasting cap and extra points in the shop, not the last round\'s', async () => {
    mount(shopGame({ sides: { ...shopGame().sides, user: { ...shopGame().sides.user, score_cap: 24, base_cap: 21, extra_points: 5, base_extra: 2 } } }), undefined, SEAT, FACES);
    await settle();
    const values = [...document.querySelectorAll('dl dd')].map((d) => d.textContent);
    expect(values).toEqual(['21', '2']);
  });

  it('keeps the timed-out status while she draws on after the step that timed out', async () => {
    mount(game({ to_move: 'character', legal_actions: ['advance'], choice_left_s: null, user: { stood: true, timed_out: true }, events: [{ type: 'draw', side: 'character', card: card(3) }] }));
    await settle();
    expect(screen.getByRole('status').textContent).toContain('决策超时，已自动停牌；等待角色行动。');
  });
});

describe('CardsRoot shop and summary', () => {
  it('drops the pick when a refresh brings another good to the picked slot', async () => {
    const { answer, feed } = mount(shopGame(), undefined, SEAT, FACES);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Relic one，3 巫术金块' }));
    expect(screen.getByRole('button', { name: '购买' })).toBeTruthy();
    const g = shopGame();
    g.shop!.slots[0] = { ...g.shop!.slots[0]!, id: 'R2' };
    answer.table = g;
    feed('blackjack');
    await settle();
    expect(screen.getByRole('button', { name: 'Relic two，3 巫术金块' }).getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByRole('button', { name: '请选择商品' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('shows a relic slot left empty by an empty relic pool without a good or a price', async () => {
    const g = shopGame();
    g.shop!.slots[3] = { kind: 'relic', id: null, price: 6, full_price: 6, locked: false, sold: true, full: false };
    mount(g, undefined, SEAT, FACES);
    await settle();
    const empty = screen.getByRole('list', { name: '货架' }).querySelectorAll(':scope > li')[3]!;
    expect(empty.textContent).toBe('');
  });

  it('describes a good to a screen reader with its description and why it cannot be bought', async () => {
    mount(shopGame({ sides: { ...shopGame().sides, user: { ...shopGame().sides.user, gold: 2 } } }), undefined, SEAT, FACES);
    await settle();
    const good = screen.getByRole('button', { name: 'Relic one，3 巫术金块' });
    // The accessible description: the text of each element aria-describedby names, in order.
    const description = (good.getAttribute('aria-describedby') ?? '').split(' ').map((id) => document.getElementById(id)?.textContent ?? '').join(' ');
    expect(description).toContain('Cap up');
    expect(description).toContain('巫术金块不足');
  });

  it('keeps each seat\'s whole name readable on the shop\'s and the summary\'s name', async () => {
    mount(shopGame(), undefined, SEAT, FACES);
    await settle();
    const players = screen.getByRole('list', { name: '玩家' }).querySelectorAll('li');
    for (const li of players) expect(li.querySelector('span[title]')?.getAttribute('title')).toBeTruthy();
    cleanup();
    mount(ROUND, undefined, SEAT, FACES);
    await settle();
    const rows = screen.getByRole('region', { name: '2轮点数小结' }).querySelectorAll('li[data-who]');
    for (const li of rows) {
      const name = li.querySelector('span[title]');
      expect(name?.getAttribute('title')).toBe(name?.textContent);
      expect(name?.textContent).toBeTruthy();
    }
  });
});

describe('CardsRoot words', () => {
  it('names the side\'s own cap when its points reach a cap a relic raised', async () => {
    const { container } = mount(game({ user: { points: 24, score_cap: 24, stood: true } }));
    await settle();
    expect(container.textContent).toContain('正好 24 点');
  });

  it('does not say the user stood while she draws after the user went bust', async () => {
    mount(game({ to_move: 'character', legal_actions: ['advance'], choice_left_s: null, user: { points: 25, busted: true, stood: true } }));
    await settle();
    const status = screen.getByRole('status').textContent;
    expect(status).not.toContain('你已停牌');
    expect(status).toContain('你的回合已结束，等待角色行动。');
  });

  it('reports a card a relic discarded in words', async () => {
    mount(game({ events: [{ type: 'relic', side: 'user', relic: 'R1', effects: [{ type: 'discard', value: card(7) }] }] }), undefined, SEAT, FACES);
    await settle();
    const report = screen.getByRole('status', { name: '巫术祝福效果触发' }).textContent;
    expect(report).toContain('弃掉了牌');
    expect(report).not.toContain('effect.discard');
  });

  it('gives no place on a tied game and says it is a tie', async () => {
    mount(game({ phase: 'game_over', legal_actions: [], choice_left_s: null, winner: null, user: { hp: 0, hp_lost: 2 }, character: { hp: 0, hp_lost: 2 } }), undefined, SEAT, FACES);
    await settle();
    const final = screen.getByRole('dialog', { name: '终局结算' });
    expect(final.textContent).not.toContain('1st');
    expect(final.textContent).toContain('平局');
  });

  it('tags the seats of the info panel in the page\'s language', async () => {
    mount(game(), undefined, SEAT, FACES);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: '你的玩家信息' }));
    expect(screen.getByRole('dialog', { name: '你的玩家信息' }).querySelector('footer')?.textContent).toBe('你');
  });

  it('says on the buy key why a picked good cannot be bought', async () => {
    mount(shopGame({ sides: { ...shopGame().sides, user: { ...shopGame().sides.user, gold: 2 } } }), undefined, SEAT, FACES);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: 'Relic one，3 巫术金块' }));
    expect(screen.getByRole('button', { name: '巫术金块不足' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('names the good on its lock key', async () => {
    mount(shopGame(), undefined, SEAT, FACES);
    await settle();
    const good = screen.getByRole('button', { name: 'Relic one，3 巫术金块' }).closest('li')!;
    expect(within(good).getByRole('button', { name: /锁定/ }).getAttribute('aria-label')).toContain('Relic one');
  });

  it('names a temporary enhanced card\'s enhance and that it is temporary', async () => {
    mount(game({ user: { hand: [{ ...card(9), enh: 'gold', temp: true }, card(4, 'hearts')] } }), undefined, SEAT, FACES);
    await settle();
    const first = screen.getByRole('list', { name: '你的手牌' }).querySelector('[role="img"]')!;
    expect(first.getAttribute('aria-label')).toContain('Gilded');
    expect(first.getAttribute('aria-label')).toContain('临时');
  });

  it('shows the refresh price once on its key and keeps it in the key\'s name', async () => {
    mount(shopGame(), undefined, SEAT, FACES);
    await settle();
    const refresh = screen.getByRole('button', { name: /刷新/ });
    expect(refresh.textContent!.match(/\d+/g)).toEqual(['1']);
    expect(refresh.getAttribute('aria-label')).toContain('1');
  });
});

describe('tableOf', () => {
  // Her seat on the renderer's frame at 1920 x 1050, where the table spans 230 to 1690 at the bottom and its wings top 901.
  const MEASURED: CardsSeat = { head: { x: 901, y: 604, width: 136, height: 136 }, hand: { x: 801, y: 936, width: 320, height: 26 } };

  it('grows with her on a larger screen and keeps to the screen where the table is wider', () => {
    const double = (r: CardsSeat['head']) => ({ x: r.x * 2, y: r.y * 2, width: r.width * 2, height: r.height * 2 });
    const b = tableOf({ head: double(MEASURED.head), hand: double(MEASURED.hand) }, { width: 3840, height: 2100 });
    expect(b.left).toBeCloseTo(460, -1);
    expect(b.width).toBeCloseTo(2920, -1);
    expect(b.unit).toBe(2);
    const narrow = tableOf(MEASURED, { width: 1400, height: 1050 });
    expect(narrow.left + narrow.width).toBe(1400);
  });
});

it('keeps an enhanced card readable when its rainbow texture is missing', () => {
  const face = { png: png('colorful_face') };
  const back = { png: png('colorful_back') };
  const faces = readFace2d({
    ...(FACES.face2d as object),
    styles: {
      colorful: {
        front: { keywords: ['_PLAYINGCARD_RAINBOW'], properties: { _BaseColorMap: face } },
        back: { properties: { _BaseColorMap: back } },
      },
    },
  });
  const card = faces?.enh?.colorful;
  expect(card?.face).toContain(face.png);
  expect(card?.back).toContain(back.png);
  expect(card?.rainbow).toBeUndefined();
});

it('draws no broken picture in an empty seat\'s frame when the game art does not load: the dark square and its two lines stay', () => {
  const { container } = render(<Avatar />);
  for (const img of container.querySelectorAll('img')) fireEvent.error(img);
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelectorAll('[data-avatar="empty"] i')).toHaveLength(2);
});
