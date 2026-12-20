import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { StreamEvent } from '../../src/bridge';
import { appNow } from '../../src/bridge/clock';
import type { BriefDay, BriefRange } from '../../src/pages/overview/briefDay';
import type { WireGame } from '../../src/surfaces/desktop/cards/api';

// The browser demo answers as agentd does: every key on screen reaches a route, and a state it shows is one agentd sends.

afterEach(() => {
  vi.useRealTimers();
  window.location.hash = '';
});

const bridge = (demo?: string) => {
  window.location.hash = demo ? `#/?demo=${demo}` : '';
  return createFakeBridge({ surface: 'main', still: true });
};
const get = async <T>(b: ReturnType<typeof bridge>, path: string) => (await b.agentd.request<T>('GET', path)).body!;
const table = async (b: ReturnType<typeof bridge>) => (await get<{ game: WireGame | null }>(b, '/play/blackjack')).game!;

describe('demo live screen', () => {
  it('starts and stops from the start key and tests the connection only with a key saved', async () => {
    const b = bridge();
    expect((await b.agentd.request<{ ok: boolean }>('POST', '/live/test', {})).body).toEqual({ ok: false });
    await b.agentd.request('POST', '/live/key', { api_key: 'demo' });
    expect((await b.agentd.request<{ ok: boolean }>('POST', '/live/test', {})).body).toEqual({ ok: true });
    await b.desktop.action('collaborate', JSON.stringify({ fps: 30, video: false }));
    expect((await get<{ on: boolean }>(b, '/live/state')).on).toBe(true);
    expect((await b.agentd.request('POST', '/live/stop', {})).status).toBe(200);
    expect((await get<{ on: boolean }>(b, '/live/state')).on).toBe(false);
  });
});

describe('demo voice model pick', () => {
  it('gives a model file to import', async () => {
    expect(await bridge().files.pickFile({ purpose: 'voice_model' })).toMatchObject({ handle: expect.any(String) });
  });
});

describe('demo recap days', () => {
  const dayBack = (n: number) => {
    const d = new Date(appNow() - n * 86400_000);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

  it('counts nothing of a day the app did not run, in the range and on the day', async () => {
    const b = bridge();
    const range = await get<BriefRange>(b, `/brief/range?from=${dayBack(3)}&to=${dayBack(0)}`);
    expect(range.days.find((d) => d.date === dayBack(2))?.recorded).toBe(false);
    const ran = await Promise.all([3, 1, 0].map((n) => get<BriefDay>(b, `/brief/day?date=${dayBack(n)}`)));
    expect(sum(range.categories.map((c) => c.minutes))).toBe(sum(ran.flatMap((d) => d.focus.categories.map((c) => c.minutes))));
    expect(sum(range.apps.map((a) => a.minutes))).toBe(sum(ran.flatMap((d) => d.focus.apps.map((a) => a.minutes))));
    expect(sum(range.clips.map((c) => c.seconds))).toBe(sum(ran.flatMap((d) => d.her.clips.map((c) => c.seconds))));
    expect(sum(Object.values(range.states ?? {}))).toBe(sum(ran.flatMap((d) => Object.values(d.her.states ?? {}))));
    const missed = await get<BriefDay>(b, `/brief/day?date=${dayBack(2)}`);
    expect(Object.values(missed.items).map((i) => i.today)).toEqual(Object.values(missed.items).map(() => 0));
    expect([missed.focus.apps, missed.focus.categories, missed.her.clips, missed.her.lines, missed.errors, missed.memories]).toEqual([[], [], [], [], [], []]);
  });
});

describe('demo Breeze diagnostics', () => {
  it('names Breeze as the voice engine of every demo that picks it', async () => {
    for (const demo of ['voice-breeze-mine', 'voice-breeze-en', 'voice-breeze-ja']) {
      const state = await get<{ connections: { tts: { provider: string } } }>(bridge(demo), '/diag/state');
      expect(state.connections.tts.provider, demo).toBe('local-breeze');
    }
  });
});

describe('demo card table', () => {
  it('ends a settled round\'s summary on its own and tells the feed', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
    const b = bridge('round');
    const events: StreamEvent[] = [];
    b.feed.subscribe((e) => events.push(e), () => {});
    expect((await table(b)).phase).toBe('round_over');
    await vi.advanceTimersByTimeAsync(7000);
    expect(events.filter((e) => e.event === 'blackjack')).toHaveLength(1);
    const next = await table(b);
    expect([next.round, next.phase]).toEqual([3, 'play']);
  });

  it('keeps a bought good to its own shop and to the answers after the buy', async () => {
    const b = bridge('shop');
    const before = await table(b);
    await b.agentd.request('POST', '/play/blackjack/shop', { action: 'buy', slot: 3 });
    expect(before.shop!.slots[3]!.sold).toBe(false);
    window.location.hash = '#/?demo=shopwait';
    expect((await table(b)).shop!.slots[3]!.sold).toBe(false);
    window.location.hash = '#/?demo=shop';
    expect((await table(b)).shop!.slots[3]!.sold).toBe(false);
  });

  it('holds no card of a hand in any seat\'s remaining deck', async () => {
    const g = await table(bridge('turn'));
    const key = (c: { rank: number; suit: string }) => `${c.rank}${c.suit}`;
    const held = [...g.sides.user.hand, ...g.sides.character.hand].map(key);
    const left = [...g.sides.user.remaining, ...g.sides.character.remaining].map(key);
    expect(held.filter((c) => left.includes(c))).toEqual([]);
  });

  it('pays the settle gold as agentd does: 6 to the winner, 3 to a bust', async () => {
    const gold = async (demo: string) => (await table(bridge(demo))).events.filter((e) => e.type === 'gold');
    expect(await gold('settle')).toEqual([{ type: 'gold', side: 'user', delta: 6, reason: 'settle' }, { type: 'gold', side: 'character', delta: 3, reason: 'settle' }]);
    expect(await gold('settlebust')).toEqual([{ type: 'gold', side: 'user', delta: 3, reason: 'settle' }, { type: 'gold', side: 'character', delta: 6, reason: 'settle' }]);
  });
});
