import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { motionImportReason } from '../../src/features/character/labels';
import i18next from '../../src/i18n';
import { useMotionImport } from '../../src/pages/character/useMotionImport';
import { useOutfitImport } from '../../src/pages/character/useOutfitImport';
import type { StreamEvent } from '../../src/bridge';
import { appNow } from '../../src/bridge/clock';
import type { BriefDay, BriefRange } from '../../src/pages/overview/briefDay';
import type { WireGame } from '../../src/surfaces/desktop/cards/api';
import type { WireChatgpt, WireModelSettings, WireModelTest } from '../../src/pages/settings/wire';
import { CHAT_DEMO } from '../../src/mock/fixtures/chatDemo';
import { ROWS } from '../../src/mock/settings';
import { SETTINGS } from '../../../protocol/settings/settings.generated.mts';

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

describe('demo settings schema', () => {
  type Item = { key: string; kind: string; default: unknown; restart: string; options?: string[]; min?: number; max?: number; step?: number; format?: string };
  const KIND: Record<string, string> = { toggle: 'toggle', choice: 'select', dropdown: 'select', slider: 'slider', hotkey: 'hotkey', text: 'text' };
  const CAPS: Record<string, string> = { control: '⌃', option: '⌥', shift: '⇧', command: '⌘', space: 'Space' };
  // app/electron webHotkey on macOS; settings.json writes modifiers in canonical order.
  const caps = (name: string) => (name === 'right_option' ? '右⌥' : name.split('+').filter(Boolean).map((p) => CAPS[p] ?? p.toUpperCase()).join(''));

  it('serves each row with the kind, default, options and restart the app reads from settings.json', async () => {
    const rows = new Map((await bridge().settings.schema()).map((r) => [r.id, r]));
    const items = new Map((SETTINGS as unknown as Item[]).map((i) => [i.key, i]));
    const drift = ROWS.flatMap(([id, , key]) => {
      const item = items.get(key);
      if (!item) return [];
      const row = rows.get(id)!;
      const want = { kind: KIND[item.kind], default: item.kind === 'hotkey' ? caps(String(item.default)) : item.default, restart: item.restart,
        options: item.options, range: item.kind === 'slider' ? [item.min, item.max, item.step, item.format] : undefined };
      const got = { kind: row.kind, default: row.default, restart: row.restart, options: row.options?.map((o) => o.value),
        range: row.kind === 'slider' ? [row.min, row.max, row.step, row.format] : undefined };
      return JSON.stringify(want) === JSON.stringify(got) ? [] : [`${id}: ${JSON.stringify(got)} ≠ ${JSON.stringify(want)}`];
    });
    expect(drift).toEqual([]);
  });

  it('shows the desktop the same global keys the settings save', async () => {
    const b = bridge();
    const { saved } = await b.settings.read();
    const { hotkeys } = await new Promise<{ hotkeys: Record<string, string> }>((resolve) => b.desktop.onState(resolve));
    expect(Object.fromEntries(Object.keys(hotkeys).map((k) => [k, saved[k]]))).toEqual(hotkeys);
  });
});

describe('demo model connection', () => {
  it('tests the connection of the kernel the demo runs', async () => {
    const b = bridge('pi');
    const test = (await b.agentd.request<WireModelTest>('POST', '/model/test', {})).body!;
    expect([test.kernel, test.provider, test.cost_usd]).toEqual(['pi', 'anthropic', 0.0012]);
  });

  it('keeps a ChatGPT sign-in pending until it is canceled', async () => {
    const b = bridge('chatgpt');
    const pending = async () => (await get<WireModelSettings>(b, '/model/settings?demo=chatgpt')).chatgpt.pending;
    const started = (await b.agentd.request<WireChatgpt>('POST', '/model/chatgpt/start', {})).body!;
    expect([started.pending, started.profiles.length]).toEqual([true, 3]);
    expect(await pending()).toBe(true);
    expect((await b.agentd.request<WireChatgpt>('POST', '/model/chatgpt/cancel', {})).body!.pending).toBe(false);
    expect(await pending()).toBe(false);
  });
});

describe('demo chat memories', () => {
  it('points the chat demos only at facts the memory page lists', async () => {
    const ids = new Set((await get<{ facts: Array<{ fact_id: string }> }>(bridge(), '/memory')).facts.map((f) => f.fact_id));
    const named = Object.values(CHAT_DEMO).flatMap((s) => [...s.facts.map((f) => f.fact_id), ...Object.values(s.learned).flat()]);
    expect(named.filter((id) => !ids.has(id))).toEqual([]);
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

describe('demo imports and her body as native keeps them', () => {
  const boardBridge = () => {
    window.location.hash = '#/?board=1';
    return createFakeBridge({ surface: 'main', still: true });
  };
  /** An import's stages run on timers: let them finish. */
  const finished = async <T>(p: Promise<T>) => {
    await vi.advanceTimersByTimeAsync(2000);
    return p;
  };

  it('gives a motion imported after a removal an id no other motion has', async () => {
    vi.useFakeTimers();
    const b = boardBridge();
    const first = await finished(b.character.importMotion());
    expect(first.ok).toBe(true);
    await b.character.removeMotion('si', 'imported_cheer_wave');
    const second = await finished(b.character.importMotion());
    const ids = (await b.avatar.actions()).map((a) => a.id);
    expect(second.ok && first.ok && second.action.id).not.toBe(first.ok && first.action.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('refuses an import while another runs, and the pages say it is busy', async () => {
    vi.useFakeTimers();
    const b = boardBridge();
    window.agenticComplex = b;
    const toast = vi.fn();
    try {
      const running = b.character.importMotion();
      const motion = renderHook(() => useMotionImport(() => {}));
      const outfit = renderHook(() => useOutfitImport(toast, 'si', () => {}));
      await act(async () => {
        motion.result.current.run();
        outfit.result.current.run();
      });
      expect(motion.result.current.note?.reason).toBe(i18next.t('features:character.motionImport.busy'));
      expect(toast).toHaveBeenCalledWith(i18next.t('character:outfitImport.failed', { reason: i18next.t('features:character.outfitImport.busy') }), { severity: 'danger' });
      expect(await b.character.addHerMotion('si', 'wave', '挥手')).toMatchObject({ ok: false, reason: 'busy' });
      expect(await b.voice.importPack({ character: 'si' })).toMatchObject({ ok: false, reason: 'busy' });
      const { token } = (await b.mmd.scan({ folder: true })) as { token: string };
      const scan = await b.mmd.importScan({ token, items: [{ body: 0, title: '示例' }], face: null, camera: null, audio: null, bgmStartS: null, project: '示例' });
      expect(scan.ok ? null : motionImportReason(scan.reason, scan.detail)).toBe(i18next.t('features:character.motionImport.busy'));
      expect((await finished(running)).ok).toBe(true);
    } finally {
      cleanup();
      delete window.agenticComplex;
    }
  });

  it('adds a motion to the character its import started on, as native holds a switch until it ends', async () => {
    vi.useFakeTimers();
    const b = boardBridge();
    const adding = b.character.addHerMotion('si', 'wave', '挥手');
    await b.character.switchTo('voice_a');
    expect((await finished(adding)).ok).toBe(true);
    await b.character.switchTo('si');
    const listed = await b.character.listImportedMotions('si');
    expect(listed.ok && listed.motions.map((m) => m.id)).toContain('generated_wave');
  });

  it('lists only the current character\'s own motions', async () => {
    vi.useFakeTimers();
    const b = boardBridge();
    expect((await b.avatar.actions()).map((a) => a.id)).toContain('imported_cheer_wave');
    await b.character.switchTo('voice_a');
    expect((await b.avatar.actions()).map((a) => a.id)).not.toContain('imported_cheer_wave');
  });

  it('keeps each character\'s hidden layers across a switch', async () => {
    const b = boardBridge();
    await b.avatar.setLayers('si', { hide: ['coat'], show: [] });
    await b.character.switchTo('voice_a');
    await b.character.switchTo('si');
    const si = (await b.character.list()).find((c) => c.id === 'si')!;
    expect(si.layers?.find((l) => l.id === 'coat')?.visible).toBe(false);
  });

  it('sends chip-track\'s plan to no one who already left', async () => {
    vi.useFakeTimers();
    const b = bridge('chip-track');
    const seen: StreamEvent[] = [];
    b.feed.subscribe((e) => seen.push(e), () => {})();
    await vi.advanceTimersByTimeAsync(10);
    expect(seen).toEqual([]);
  });

  it('keeps 站立高度 between the lowest ground and a third of the page, as native does', async () => {
    window.location.hash = '';
    const b = createFakeBridge({ surface: 'stack', still: true });
    const grounds: number[] = [];
    b.resize.onState((s) => grounds.push(s.ground));
    await b.resize.setGround(-100);
    expect(grounds.at(-1)).toBe(-100);
    await b.resize.setGround(window.innerHeight * 0.45);
    expect(grounds.at(-1)).toBe(Math.floor(window.innerHeight / 3));
  });

  it('clears a voice service\'s token when its host changes, not when only its path does', async () => {
    const api = bridge('voice-api');
    const apiRecord = (await api.services.read()).tts_api;
    expect(await api.services.save('tts_api', { ...apiRecord, url: 'http://192.168.1.20:9880' })).toMatchObject({ ttsTokenCleared: true });
    const sync = bridge('voice-sync');
    const syncRecord = (await sync.services.read()).tts;
    expect(await sync.services.save('tts', { ...syncRecord, url: `${syncRecord.url}/v2` })).not.toHaveProperty('ttsTokenCleared');
  });
});
