import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { CardsSeat, StreamEvent } from '../../src/bridge';
import type { WireCard, WireGame } from '../../src/surfaces/desktop/cards/api';
import { gameUi, readFace2d } from '../../src/surfaces/desktop/cards/gameUi';
import { tableOf } from '../../src/surfaces/desktop/cards/table';
import { CardsRoot } from '../../src/surfaces/desktop/CardsRoot';
import { isDisabled } from './dom';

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

  it('reads the table again at each step agentd announces, such as a choice that ran out of time', async () => {
    const { paths, answer, feed } = mount(game());
    await settle();
    answer.table = game({ to_move: 'character', legal_actions: ['advance'], choice_left_s: null, user: { stood: true }, events: [{ type: 'stand', side: 'user', timeout: true }] });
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
  user: { hand: [], gold: 5, relics: ['R1', 'R2'], relic_slots: 4, extra_points: 2, deck: [card(1), card(5, 'hearts')], ready: false },
  character: { hand: [], gold: 9, relics: [], relic_slots: 4, deck: [card(2)], ready: true },
  shop: { refresh_cost: 1, pending: null, slots: [
    { kind: 'relic', id: 'R1', price: 3, full_price: 6, locked: false, sold: false },
    { kind: 'pack', id: 'PackA', price: 1, full_price: 1, locked: true, sold: false },
    { kind: 'change', id: 'ChangeA', price: 2, full_price: 2, locked: false, sold: true },
    { kind: 'relic', id: 'R9', price: 6, full_price: 6, locked: false, sold: false },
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
    fireEvent.click(screen.getByRole('button', { name: '刷新 1' }));
    await settle();
    fireEvent.click(screen.getAllByRole('button', { name: '锁定' })[0]!);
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
    fireEvent.click(pop.querySelectorAll('ol button')[0]!);
    const options = screen.getAllByRole('radio');
    expect(options.map((o) => o.textContent)).toEqual(['变为红桃', '附加「Gilded」', '删除这张牌']);
    expect(isDisabled(options[0]!)).toBe(true);
    fireEvent.click(options[1]!);
    expect(pop.textContent).toContain('Pays when drawn');
    fireEvent.click(screen.getByRole('button', { name: '确认选择' }));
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
      expect(final.textContent).toContain('巫数乱斗');
      expect(final.textContent).toContain('1st');
      expect(final.textContent).toContain('祝福一览');
      expect(final.textContent).toContain('卡牌一览');
      expect(screen.queryByRole('region', { name: '牌桌' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '前往大厅' }));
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

describe('readFace2d', () => {
  it('gives a style the rainbow layer only when its material has the rainbow keyword', () => {
    const map = (png: string | null, scale = [1, 1], offset = [0, 0]) => ({ png, scale, offset });
    const rainbow = {
      _BaseColorMap: map('cards/2d/colorful_face.png'), _BaseColor: [0.9, 0.85, 1, 1],
      _RainbowLUT: map('cards/2d/lut.png', [6, 1], [0.1, 0]), _RainbowNoise: map('cards/2d/noise.png', [2, 3], [0.5, 0.25]),
      _RainbowIntensity: 0.45, _RainbowTint: [0.82, 0.85, 0.92, 1], _RainbowLutFlowSpeed: 0.08, _RainbowAffectBaseColor: 0.25, _RainbowAffectEmissive: 1,
    };
    const side = (keywords: string[], properties: object) => ({ keywords, properties });
    const faces = readFace2d({
      ...(FACES.face2d as object),
      styles: {
        colorful: { front: side(['LINEAR_TO_GAMMA', '_PLAYINGCARD_RAINBOW'], rainbow), back: side(['_PLAYINGCARD_RAINBOW'], { _BaseColorMap: map('cards/2d/colorful_back.png') }) },
        gold: { front: side(['_PLAYINGCARD_RAINBOW'], { ...rainbow, _RainbowNoise: map(null), _RainbowLutFlowSpeed: 0 }), back: side([], { _BaseColorMap: map('cards/2d/gold_back.png') }) },
        rewind: { front: side(['_PLAYINGCARD_PARALLAX'], rainbow), back: side([], { _BaseColorMap: map('cards/2d/rewind_back.png') }) },
      },
    });
    expect(faces?.enh?.colorful?.rainbow).toEqual({
      lut: gameUi('cards/2d/lut.png'), noise: gameUi('cards/2d/noise.png'), lutST: [6, 1, 0.1, 0], noiseST: [2, 3, 0.5, 0.25],
      intensity: 0.45, tint: [0.82, 0.85, 0.92], flow: 0.08, affectBase: 0.25, affectEmissive: 1,
    });
    expect(faces?.enh?.gold?.rainbow).toMatchObject({ lut: gameUi('cards/2d/lut.png'), noise: null, flow: 0 });
    expect(faces?.enh?.rewind).toBeDefined();
    expect(faces?.enh?.rewind?.rainbow).toBeUndefined();
  });
});
