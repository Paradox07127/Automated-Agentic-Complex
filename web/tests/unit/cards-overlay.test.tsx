// `stack.html#/cards`: 桌面打牌. The user's hand as a fan, both sides' HP and points, the keys of each phase, the seconds left of
// the user's choice, 先手 by the side that reveals first, and the keys and plates as the only interactive regions; steps go to
// agentd's /play/blackjack straight from the stack page, and each step agentd announces on /feed reads the table again. The
// game's card art and shop catalogue come from game-ui/cardtable/ of the page's origin.
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { CardsSeat, StreamEvent } from '../../src/bridge';
import type { WireCard, WireGame } from '../../src/surfaces/desktop/cards/api';
import { gameUi, readFace2d } from '../../src/surfaces/desktop/cards/gameUi';
import { tableOf } from '../../src/surfaces/desktop/cards/table';
import { stepFailure } from '../../src/surfaces/desktop/cards/usePlayTable';
import { CardsRoot } from '../../src/surfaces/desktop/CardsRoot';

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
/** The points a side's score plate shows. */
const pointsOf = (scope: ParentNode, who: string) => scope.querySelector(`[data-who="${who}"] b[aria-hidden]`)?.textContent;
/** The game state a table key shows. */
const keyState = (name: string) => document.querySelector(`button[data-key="${name}"]`)?.closest('[data-state]')?.getAttribute('data-state');

describe('CardsRoot', () => {
  it('holds the user hand as a fan with both sides HP and points, and offers 抽牌 and 停牌 on their turn', async () => {
    const six = [card(1, 'clubs'), card(2), card(3), card(2, 'diamonds'), card(4), card(5, 'hearts')];
    const { container, paths } = mount(game({ user: { hand: six, points: 17, hp: 6 } }));
    await settle();
    expect(paths).toEqual(['GET /play/blackjack']);
    const hand = screen.getByRole('list', { name: '你的手牌' });
    const slots = [...hand.querySelectorAll('li')];
    expect(slots).toHaveLength(6);
    // Turned about one point: the outer cards lean outwards alike, the middle stays upright.
    const angle = (li: Element) => Number.parseFloat((li as HTMLElement).style.getPropertyValue('--a'));
    expect(angle(slots[0]!)).toBeCloseTo(-angle(slots[5]!));
    expect(angle(slots[0]!)).toBeLessThan(0);
    expect(screen.getAllByRole('meter').map((m) => m.getAttribute('aria-label'))).toEqual(['萝卜点 6/10', '萝卜点 10/10']);
    expect(pointsOf(container, 'user')).toBe('17');
    expect(keyNames()).toEqual(['抽牌', '停牌', '离场']);
    expect(screen.getByRole('status').textContent).toContain('本轮失败惩罚×2');
  });

  it('lays the HUD over her table and hangs her name, points and HP right of her head, with her stand over the cards', async () => {
    const { container } = mount(game({ character: { points: 20, hp: 8, stood: true } }));
    await settle();
    const hud = screen.getByRole('region', { name: '牌桌' });
    const px = (name: string) => Number.parseFloat(hud.style.getPropertyValue(name));
    // The table's middle under her cards' middle; her plates from the right middle of her head.
    expect(px('--tl') + px('--mid')).toBeCloseTo(SEAT.hand.x + SEAT.hand.width / 2);
    expect(px('--tl') + px('--her-x')).toBeCloseTo(SEAT.head.x + SEAT.head.width);
    expect(px('--tt') + px('--her-y')).toBeCloseTo(SEAT.head.y + SEAT.head.height / 2);
    const her = screen.getByRole('group', { name: '祀，20 点' });
    expect(her.textContent).toContain('祀');
    expect(her.querySelector('[role="meter"]')?.getAttribute('aria-label')).toBe('萝卜点 8/10');
    expect(pointsOf(container, 'character')).toBe('20');
    expect(her.textContent).toContain('点数上限 21');
    expect(her.textContent).toContain('停牌');
  });

  it('keeps her plates on the table by the middle until native places her', async () => {
    const { container } = mount(game({ character: { points: 20 } }), undefined, null);
    await settle();
    const plate = screen.getByRole('group', { name: '祀，20 点' });
    expect(plate.closest('section')?.getAttribute('aria-label')).toBe('牌桌');
    expect(plate.closest('section')?.style.getPropertyValue('--tl')).toBe('');
    expect(plate.textContent).toContain('祀');
    expect(pointsOf(container, 'character')).toBe('20');
  });

  it('reports only the keys and the two plates as interactive regions', async () => {
    const { container, regions } = mount(game());
    await settle();
    expect(container.querySelectorAll('[data-region]')).toHaveLength(5);
    expect(container.querySelector('ol [data-region]')).toBeNull();
    expect(regions).toHaveBeenCalled();
    expect(regions.mock.calls.at(-1)![0]).toHaveLength(5);
  });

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

  it('draws the game\'s cards from the app\'s face2d.json: face, suit art, rank glyph in the suit colour; the back', async () => {
    const ranks = Object.fromEntries(Array.from({ length: 13 }, (_, i) => [String(i + 1), png(`rank_${i + 1}`)]));
    const suit = (s: string) => Object.fromEntries(Array.from({ length: 13 }, (_, i) => [String(i + 1), png(i < 10 ? `suit_${s}` : `suit_${s}_${i + 1}`)]));
    const face2d = {
      size: [206, 288], face: png('face'), back: png('back'), rank: ranks,
      suit: { spades: suit('spades'), hearts: suit('hearts'), diamonds: suit('diamonds'), clubs: suit('clubs') },
      rank_color: { spades: [0.08, 0.08, 0.1, 1], hearts: [0.949, 0.09, 0.475, 1], diamonds: [0.949, 0.09, 0.475, 1], clubs: [0.08, 0.08, 0.1, 1] },
    };
    mount(game({ user: { hand: [card(1, 'hearts'), card(12, 'spades')] } }), undefined, SEAT, { face2d });
    await settle();
    const hand = screen.getByRole('list', { name: '你的手牌' });
    const [ace, queen] = within(hand).getAllByRole('img');
    expect(ace!.getAttribute('aria-label')).toBe('红桃 A');
    expect([...ace!.querySelectorAll('img')].map((i) => i.getAttribute('src'))).toEqual([png('face'), png('suit_hearts')]);
    const glyph = ace!.lastElementChild as HTMLElement;
    expect(glyph.style.getPropertyValue('--glyph')).toBe(`url("${png('rank_1')}")`);
    expect(glyph.style.getPropertyValue('--ink')).toBe('rgb(242 23 121 / 1)');
    expect([...queen!.querySelectorAll('img')].map((i) => i.getAttribute('src'))).toEqual([png('face'), png('suit_spades_12')]);
    expect((queen!.lastElementChild as HTMLElement).style.getPropertyValue('--ink')).toBe('rgb(20 20 26 / 1)');
    expect(ace!.style.getPropertyValue('--w')).toBe('206');
    expect([...hand.querySelectorAll('[aria-hidden="true"] img')].map((i) => i.getAttribute('src'))).toEqual([png('back'), png('back')]);
    expect(hand.querySelector('svg')).toBeNull();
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

  it('builds each key from the game\'s layers and shows its state: normal, the pressed one held, the other dark, one that cannot be pressed empty', async () => {
    mount(game({ legal_actions: ['hit', 'stand'] }));
    await settle();
    expect([keyState('hit'), keyState('stand')]).toEqual(['normal', 'normal']);
    const hit = screen.getByRole('button', { name: '抽牌' });
    expect([...hit.querySelectorAll('[data-layer]')].map((l) => l.getAttribute('data-layer'))).toEqual(['cap', 'bar', 'stripe', 'light', 'select', 'loop']);
    expect(hit.querySelector('[data-layer="select"] img')?.getAttribute('src')).toBe('http://localhost:3000/game-ui/cardtable/hud/deco_card_game_hud_06.png');
    const stand = screen.getByRole('button', { name: '停牌' });
    expect([...stand.querySelectorAll('[data-layer]')].map((l) => l.getAttribute('data-layer'))).toEqual(['cap', 'bar', 'light', 'select']);
    const request = window.agenticComplex!.agentd.request as unknown as { mockImplementation: (f: () => Promise<never>) => void };
    request.mockImplementation(() => new Promise<never>(() => {}));
    fireEvent.click(hit);
    await settle();
    expect([keyState('hit'), keyState('stand')]).toEqual(['choice', 'notSelect']);
    expect(stand.getAttribute('aria-disabled')).toBe('true');
    cleanup();
    mount(game({ legal_actions: ['stand'] }));
    await settle();
    expect([keyState('hit'), keyState('stand')]).toEqual(['empty', 'normal']);
  });

  it('shows the bust chance over 抽牌 with its level, and 牌库已耗尽 or 手牌已满 in its place; nothing without agentd\'s fields', async () => {
    const tip = () => screen.getByRole('region', { name: '牌桌' }).querySelector('[data-tip]');
    for (const [pct, level] of [[12, 'low'], [46, 'mid'], [77, 'high']] as const) {
      mount(game({ user: { bust_pct: pct, pick_tip: 'bust', remaining: [card(10), card(2)] } }));
      await settle();
      expect(tip()?.getAttribute('data-tip')).toBe('bust');
      expect(tip()?.getAttribute('data-level')).toBe(level);
      expect(tip()?.textContent).toBe(`爆牌概率不含祝福影响${pct}%`);
      cleanup();
    }
    mount(game({ legal_actions: ['stand'], user: { bust_pct: 0, pick_tip: 'no_cards', remaining: [] } }));
    await settle();
    expect(tip()?.textContent).toBe('牌库已耗尽');
    cleanup();
    mount(game({ legal_actions: ['stand'], user: { bust_pct: 30, pick_tip: 'full' } }));
    await settle();
    expect(tip()?.textContent).toBe('手牌已满');
    cleanup();
    mount(game());
    await settle();
    expect(tip()).toBeNull();
  });

  it('draws a state bubble as the game\'s shadow, plate and rim, and a score plate with its light, 21 and bust states and the +N tag', async () => {
    const { container } = mount(game({ user: { points: 21, extra_points: 3 }, character: { points: 24, busted: true } }));
    await settle();
    const bubble = container.querySelector('[data-who="character"] [data-state="bust"]')!;
    expect([...bubble.querySelectorAll('[data-layer]')].map((l) => l.getAttribute('data-layer'))).toEqual(['shadow', 'plate', 'rim']);
    const plate = (who: string) => container.querySelector(`[data-who="${who}"] [data-point]`)!;
    expect(plate('user').getAttribute('data-point')).toBe('full');
    expect(plate('character').getAttribute('data-point')).toBe('bust');
    expect(plate('user').querySelector('[data-layer="glow"]')).not.toBeNull();
    expect(plate('user').querySelector('[data-layer="extra"]')?.textContent).toBe('+3');
  });

  it('without a game offers 开始 and no hand', async () => {
    mount(null);
    await settle();
    expect(screen.queryByRole('list')).toBeNull();
    expect(keyNames()).toEqual(['开始']);
  });

  it('names her from the character list, as no desktop state reaches this overlay', async () => {
    mount(game(), undefined, null);
    await settle();
    expect(screen.getByRole('group', { name: '祀，13 点' }).textContent).toContain('祀');
    expect(screen.queryByText('角色')).toBeNull();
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

  it('counts down the seconds left of the choice while the user picks, and warns in the last ones', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    try {
      mount(game({ choice_left_s: 6.4 }));
      await act(async () => vi.advanceTimersByTimeAsync(30));
      expect(screen.getByRole('timer', { name: '还剩 7 秒' }).textContent).toBe('7');
      expect(screen.getByRole('timer').hasAttribute('data-warn')).toBe(false);
      await act(async () => vi.advanceTimersByTimeAsync(2500));
      expect(screen.getByRole('timer', { name: '还剩 4 秒' }).textContent).toBe('4');
      expect(screen.getByRole('timer').hasAttribute('data-warn')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('shows no countdown when the user does not pick', async () => {
    mount(game({ to_move: 'character', legal_actions: ['advance'], choice_left_s: null, user: { stood: true } }));
    await settle();
    expect(screen.queryByRole('timer')).toBeNull();
  });

  it('marks the side that settles first this round as 起始结算玩家', async () => {
    mount(game({ dealer: 'character' }));
    await settle();
    const flags = screen.getAllByRole('img', { name: '起始结算玩家' });
    expect(flags).toHaveLength(1);
    expect(flags[0]!.closest('[data-who]')?.getAttribute('data-who')).toBe('character');
  });

  it('says both lost when both went bust, and a tie when both ran out of HP at once', async () => {
    mount(game({ phase: 'round_over', legal_actions: [], choice_left_s: null, user: { busted: true, points: 25, hp_lost: 2, hp: 8 }, character: { busted: true, points: 23, hp_lost: 2, hp: 8 } }));
    await settle();
    expect(screen.getByRole('status').textContent).toContain('本轮双方均爆牌，各扣除 2 萝卜点。');
    expect(screen.getAllByRole('meter').map((m) => m.querySelectorAll('[data-cell="lost"]').length)).toEqual([2, 2]);
    cleanup();
    mount(game({ phase: 'game_over', legal_actions: [], choice_left_s: null, settle_left_s: 6, user: { busted: true, hp: 0, hp_lost: 1 }, character: { busted: true, hp: 0, hp_lost: 1 } }));
    await settle();
    expect(screen.getByRole('status').textContent).toContain('双方萝卜点同时耗尽，本局平局。');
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
  it('lays out the shop: gold, refresh cost, both players done or not, the goods with discount, lock, sold and poor', async () => {
    mount(shopGame(), undefined, SEAT, FACES);
    await settle();
    const shop = screen.getByRole('dialog', { name: '商店' });
    expect(shop.textContent).toContain('刷新 1');
    expect(screen.getByLabelText('巫术金块 5')).toBeTruthy();
    const goods = [...shop.querySelectorAll('ol li[data-state]')];
    expect(goods.map((g) => g.getAttribute('data-state'))).toEqual(['open', 'open', 'sold', 'poor']);
    expect(goods[0]!.textContent).toContain('Relic one');
    expect(goods[0]!.textContent).toContain('-50%');
    expect(goods[0]!.querySelector('img')?.getAttribute('src')).toBe(ICON('r1'));
    expect(goods[1]!.querySelector('button[data-lock]')?.getAttribute('aria-pressed')).toBe('true');
    expect(goods[3]!.textContent).toContain('巫术祝福');
    expect(goods[3]!.textContent).toContain('巫术金块不足');
    const players = screen.getByRole('list', { name: '玩家' });
    expect([...players.querySelectorAll('li')].map((li) => li.getAttribute('data-state'))).toEqual(['wait', 'ready']);
    expect(screen.getByRole('button', { name: '巫术祝福 1/4，打开玩家信息' })).toBeTruthy();
    expect(screen.getByRole('timer').textContent).toContain('61');
  });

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
    expect((options[0] as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(options[1]!);
    expect(pop.textContent).toContain('Pays when drawn');
    fireEvent.click(screen.getByRole('button', { name: '确认选择' }));
    await settle();
    expect(request.mock.calls.filter((c) => c[0] === 'POST').map((c) => c[2])).toEqual([{ action: 'pick', choice: { card: 1, option: 1 } }]);
  });

  it('asks a relic\'s suit with the deck\'s counts and the last pick, and a rewind card keep or discard', async () => {
    const g = shopGame({ pending: { kind: 'suit', relic: 'R1', counts: { spades: 3, hearts: 1 }, last: 'hearts' } });
    mount(g, { status: 200, body: { game: g } }, SEAT, FACES);
    let request = window.agenticComplex!.agentd.request as unknown as { mock: { calls: unknown[][] } };
    await settle();
    expect(screen.getByRole('dialog', { name: '请选择 1 个花色' }).textContent).toContain('上次选择为 红桃');
    expect(screen.getAllByRole('radio').map((r) => r.textContent)).toEqual(['黑桃3 张', '红桃1 张', '梅花0 张', '方片0 张']);
    fireEvent.click(screen.getAllByRole('radio')[0]!);
    fireEvent.click(screen.getByRole('button', { name: '确认选择' }));
    await settle();
    expect(request.mock.calls.filter((c) => c[0] === 'POST').map((c) => c[2])).toEqual([{ action: 'pick', choice: 'spades' }]);
    cleanup();
    const r = game({ pending: { kind: 'rewind', card: { ...card(4), enh: 'rewind' } } });
    mount(r, { status: 200, body: { game: r } }, SEAT, FACES);
    request = window.agenticComplex!.agentd.request as unknown as { mock: { calls: unknown[][] } };
    await settle();
    fireEvent.click(screen.getByRole('button', { name: '丢弃' }));
    await settle();
    expect(request.mock.calls.filter((c) => c[0] === 'POST').map((c) => c[2])).toEqual([{ action: 'pick', choice: 'discard' }]);
  });

  it('reports the user\'s relic at the top left with the catalogue\'s line and one row per effect; hers silently', async () => {
    mount(game({ events: [
      { type: 'relic', side: 'character', relic: 'R2', effects: [{ type: 'cap', value: 5 }] },
      { type: 'relic', side: 'user', relic: 'R1', effects: [{ type: 'cap', value: 2 }, { type: 'gold', value: -1 }] },
    ] }), undefined, SEAT, FACES);
    await settle();
    const report = screen.getByRole('status', { name: '巫术祝福效果触发' });
    expect(report.textContent).toContain('Relic one');
    expect(report.textContent).toContain('Fired line');
    expect([...report.querySelectorAll('li')].map((li) => li.textContent)).toEqual(['点数上限 +2', '巫术金块 -1']);
    expect(report.querySelector('li img')?.getAttribute('src')).toBe(ICON('cap'));
    expect(screen.queryByText('Relic two')).toBeNull();
  });

  it('settles a round with each seat\'s gold and lost HP, and opens a seat\'s details from its name plate', async () => {
    mount(game({
      phase: 'round_over', legal_actions: [], choice_left_s: null, shop_s: 90, settle_left_s: 2, settle_count_s: 3.9, round_winner: 'user',
      user: { points: 20, stood: true, gold: 6, relics: ['R1'], deck: [card(3), card(4, 'hearts'), { ...card(8, 'hearts'), temp: true }] },
      character: { points: 24, busted: true, hp: 8, hp_lost: 2, gold: 3 },
      events: [{ type: 'round_end', winner: 'user', hp_loss: { character: 2 } }, { type: 'gold', side: 'user', delta: 6, reason: 'settle' }, { type: 'gold', side: 'character', delta: 3, reason: 'settle' }],
    }), undefined, SEAT, FACES);
    await settle();
    const summary = screen.getByRole('region', { name: '2轮点数小结' });
    const rows = [...summary.querySelectorAll('li[data-who]')];
    expect(rows.map((r) => r.getAttribute('data-who'))).toEqual(['user', 'character']);
    expect(rows[0]!.textContent).toContain('+6');
    expect(rows[1]!.textContent).toContain('-2');
    expect(summary.textContent).toContain('即将进入商店…');
    fireEvent.click(screen.getByRole('button', { name: '你的玩家信息' }));
    const info = screen.getByRole('dialog', { name: '你的玩家信息' });
    expect(info.textContent).toContain('Relic one');
    fireEvent.click(screen.getByRole('tab', { name: '牌库' }));
    expect(info.textContent).toContain('临时牌 1');
  });
});

const HER = { head: 'agentic-complex-ui://app/characters/si/head.png', portrait: 'agentic-complex-ui://app/characters/si/portrait.png' };
const HUD = (n: string) => `http://localhost:3000/game-ui/cardtable/hud/${n}.png`;

describe('CardsRoot panels as the game\'s', () => {
  it('sums up a round as N轮点数小结: a row per seat with the game\'s head, carrots, -N or thumbs-up, extra points, bust block and gold', async () => {
    mount(game({
      phase: 'round_over', legal_actions: [], choice_left_s: null, shop_s: 90, settle_left_s: 3.5, settle_count_s: 3.9, round_winner: 'user',
      user: { points: 18, stood: true, extra_points: 3, gold: 6 }, character: { points: 24, busted: true, hp: 8, hp_lost: 2, gold: 3 },
      events: [{ type: 'gold', side: 'user', delta: 6, reason: 'settle' }],
    }), undefined, SEAT, FACES, HER);
    await settle();
    const summary = screen.getByRole('region', { name: '2轮点数小结' });
    expect(summary.querySelector('h2')?.textContent).toBe('2轮点数小结');
    expect(summary.textContent).toContain('点数本局牌型');
    const [mine, hers] = [...summary.querySelectorAll('li[data-who]')] as HTMLElement[];
    expect(mine!.getAttribute('data-state')).toBe('normal');
    expect(mine!.querySelector('[data-layer="extra"]')?.textContent).toBe('额外点数+3');
    expect(mine!.textContent).toContain('21');
    expect(mine!.querySelector('[data-avatar]')?.getAttribute('data-avatar')).toBe('empty');
    expect([...mine!.querySelectorAll('[data-avatar] img')].map((i) => i.getAttribute('src'))).toEqual([HUD('icon_friend_cell_char_block'), HUD('icon_user_avatar_frame_endfield_1')]);
    expect(within(mine!).getByRole('img', { name: '未扣除萝卜点' })).toBeTruthy();
    expect(mine!.textContent).toContain('+6');
    expect(hers!.getAttribute('data-state')).toBe('bust');
    expect(hers!.querySelector('[data-avatar] img')?.getAttribute('src')).toBe(HER.head);
    for (const row of [mine!, hers!]) expect((row.querySelector('[data-layer="theme"]') as HTMLElement).style.backgroundImage).toContain(HUD('business_card_topic_normal_2'));
    expect(hers!.querySelector('[data-delta="lost"]')?.textContent).toBe('-2');
    expect(hers!.querySelector('[data-block="bust"]')?.textContent).toBe('爆牌');
    expect(within(hers!).getByRole('img', { name: '萝卜点 8/10' }).querySelectorAll('[data-cell="lost"]')).toHaveLength(2);
    expect(summary.querySelector('footer')?.textContent).toBe('3即将进入商店…');
  });

  it('counts the summary down from agentd\'s settle_left_s once its rows have played, and leaves the move to agentd', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    try {
      mount({ ...ROUND, shop_s: 90 });
      await act(async () => vi.advanceTimersByTimeAsync(30));
      const summary = screen.getByRole('region', { name: '2轮点数小结' });
      expect(summary.querySelector('footer')).toBeNull();
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(summary.querySelector('footer')?.textContent).toBe('3即将进入商店…');
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      expect(summary.querySelector('footer')?.textContent).toBe('0即将进入商店…');
      expect(screen.getByRole('region', { name: '2轮点数小结' })).toBe(summary);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hangs her head in the game\'s frame on her name plate', async () => {
    mount(game(), undefined, SEAT, null, HER);
    await settle();
    const plate = screen.getByRole('button', { name: '祀的玩家信息' });
    expect([...plate.querySelectorAll('img')].map((i) => i.getAttribute('src'))).toEqual([HER.head, HUD('icon_user_avatar_frame_endfield_1')]);
  });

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

  it('opens 玩家信息 with the cyan block and the deck by suit, marking what this round drew and threw away', async () => {
    const deck = [card(1), card(5), card(7), card(4, 'hearts')];
    mount(game({ user: { hand: [card(5)], points: 5, gold: 2, extra_points: 4, deck, remaining: [card(1), card(4, 'hearts')] } }), undefined, SEAT, FACES);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: '你的玩家信息' }));
    const info = screen.getByRole('dialog', { name: '你的玩家信息' });
    expect(info.textContent).toContain('玩家信息');
    for (const label of ['萝卜点', '巫术金块', '当前点数', '额外点数', '结算时若没有爆牌，则结算点数=当前点数+额外点数']) expect(info.textContent).toContain(label);
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(['巫术祝福', '手牌', '牌库']);
    fireEvent.click(screen.getByRole('tab', { name: '牌库' }));
    expect(info.textContent).toContain('总计 4');
    const spades = info.querySelector('li[data-suit="spades"]')!;
    expect([...spades.querySelectorAll('[data-mark]')].map((c) => c.getAttribute('data-mark'))).toEqual(['drawn', 'thrown']);
    expect(info.textContent).toContain('本轮已抽出');
    expect(info.textContent).toContain('本轮已弃置');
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

  it('says why 再来一局 failed on the final results', async () => {
    mount(game({ phase: 'game_over', legal_actions: [], choice_left_s: null, winner: 'user', character: { hp: 0, hp_lost: 2 } }), { status: 409, body: { error: 'illegal_action' } }, SEAT, FACES);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: '再来一局' }));
    await settle();
    expect(screen.getByRole('dialog', { name: '终局结算' })).toBeTruthy();
    expect(document.body.textContent).toContain('当前无法执行此操作，已重新同步牌桌状态。');
  });

  it('says why a pick was refused over the open choice, in the shop and during play', async () => {
    const shown = (text: string, dialog: HTMLElement) =>
      screen.getAllByText(text).some((el) => !dialog.contains(el) && (dialog.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0);
    mount(shopGame({ pending: { kind: 'pack', offer: [card(2), card(7, 'hearts')] } }), { status: 409, body: { error: 'illegal_action' } }, SEAT, FACES);
    await settle();
    fireEvent.click(screen.getByRole('button', { name: '放弃' }));
    await settle();
    expect(shown('当前无法执行此操作，已重新同步牌桌状态。', screen.getByRole('dialog', { name: '卡包' }))).toBe(true);
    cleanup();
    mount(game({ legal_actions: [], pending: { kind: 'rewind', card: { ...card(4), enh: 'rewind' } } }), { status: 409, body: { error: 'illegal_action' } }, SEAT, FACES);
    await settle();
    const dialog = screen.getByRole('button', { name: '丢弃' }).closest('[role="dialog"]') as HTMLElement;
    fireEvent.click(screen.getByRole('button', { name: '丢弃' }));
    await settle();
    expect(shown('当前无法执行此操作，已重新同步牌桌状态。', dialog)).toBe(true);
    expect(screen.getAllByText('当前无法执行此操作，已重新同步牌桌状态。')).toHaveLength(1);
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

  it('shows the score plate as bust only when agentd says the hand went bust', async () => {
    const plate = (c: HTMLElement) => c.querySelector('[data-who="user"] [data-point]')!.getAttribute('data-point');
    let { container } = mount(game({ user: { points: 23, score_cap: 21, busted: false } }));
    await settle();
    expect(plate(container)).not.toBe('bust');
    cleanup();
    ({ container } = mount(game({ user: { points: 23, score_cap: 21, busted: true } })));
    await settle();
    expect(plate(container)).toBe('bust');
  });

  it('does not say the user stood while they answer a choice during play', async () => {
    const { container } = mount(game({ legal_actions: [], pending: { kind: 'peek', offer: [card(2), card(7, 'hearts')] } }), undefined, SEAT, FACES);
    await settle();
    expect(container.textContent).not.toContain('你已停牌，等待角色行动。');
  });

  it('names the user\'s gold for assistive tech', async () => {
    mount(game({ user: { gold: 5 } }));
    await settle();
    expect(screen.getByRole('img', { name: '巫术金块 5' })).toBeTruthy();
  });

  it('deals in a card that pushes the first one out of a full hand as a new card', async () => {
    const { answer, feed } = mount(game({ user: { hand: [card(2), card(3), card(4)] } }), undefined, SEAT, FACES);
    await settle();
    const before = screen.getByRole('list', { name: '你的手牌' }).querySelectorAll('li')[2];
    answer.table = game({ user: { hand: [card(3), card(4), card(5)] }, events: [{ type: 'draw', side: 'user', card: card(5), forced: false }] });
    feed('blackjack');
    await settle();
    const after = screen.getByRole('list', { name: '你的手牌' }).querySelectorAll('li')[2];
    expect(after).not.toBe(before);
    expect(after!.hasAttribute('data-fresh')).toBe(true);
  });

  it('says the card art is missing when face2d.json is not JSON, and names each card in words', async () => {
    mount(game(), undefined, SEAT, { face2d: '{' });
    await settle();
    expect(screen.getByText('当前应用未包含牌面素材，手牌将以文字形式显示。')).toBeTruthy();
    expect([...screen.getByRole('list', { name: '你的手牌' }).querySelectorAll('li')].map((li) => li.textContent)).toEqual(['黑桃 9', '红桃 4']);
  });

  it('says a step that failed outside agentd in words, not as a raw error', () => {
    for (const e of [new Error('socket closed'), {}]) {
      const text = stepFailure(e);
      expect(text).not.toContain('Error:');
      expect(text).not.toContain('[object Object]');
    }
  });
});

describe('tableOf', () => {
  // Her seat on the renderer's frame at 1920 x 1050, where the table spans 230 to 1690 at the bottom and its wings top 901.
  const MEASURED: CardsSeat = { head: { x: 901, y: 604, width: 136, height: 136 }, hand: { x: 801, y: 936, width: 320, height: 26 } };

  it('finds the table the renderer draws from her head and the middle of her cards', () => {
    const b = tableOf(MEASURED, { width: 1920, height: 1050 });
    expect(b.left).toBeCloseTo(230, -1);
    expect(b.left + b.width).toBeCloseTo(1690, -1);
    expect(b.top).toBeCloseTo(901, -1);
    expect(b.left + b.mid).toBe(961);
    expect(b.unit).toBe(1);
  });

  it('grows with her on a larger screen and keeps to the screen where the table is wider', () => {
    const double = (r: CardsSeat['head']) => ({ x: r.x * 2, y: r.y * 2, width: r.width * 2, height: r.height * 2 });
    const b = tableOf({ head: double(MEASURED.head), hand: double(MEASURED.hand) }, { width: 3840, height: 2100 });
    expect(b.left).toBeCloseTo(460, -1);
    expect(b.width).toBeCloseTo(2920, -1);
    expect(b.unit).toBe(2);
    const narrow = tableOf(MEASURED, { width: 1400, height: 1050 });
    expect(narrow.left + narrow.width).toBe(1400);
  });

  it('does not move with the size of her cards', () => {
    const { hand } = MEASURED;
    const bigger = { x: hand.x - hand.width / 8, y: hand.y - hand.height / 8, width: hand.width * 1.25, height: hand.height * 1.25 };
    expect(tableOf({ ...MEASURED, hand: bigger }, { width: 1920, height: 1050 })).toEqual(tableOf(MEASURED, { width: 1920, height: 1050 }));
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
