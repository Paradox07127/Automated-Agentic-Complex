// 角色页 动作 →「生成」's list of the character's own motions: 收藏 then 最近 with its slots used, a row picked and played on the
// preview, 收藏 and 删除 through agentd's motion library, a kept one added to the 动作表, no play key of its own, and nothing of it
// while the plug-in or the model is off.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render as mount, screen, waitFor, within } from '@testing-library/react';
import { type ReactElement, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { AgenticComplexBridge, ServiceRecord } from '../../src/bridge/protocol';
import type { MockRoute } from '../../src/mock';
import { GenerateTry } from '../../src/pages/character/GenerateTry';
import { HerMotions } from '../../src/pages/character/HerMotions';
import { pluginsOn, pluginsReset } from './plugins';

type Row = { id: string; prompt: string; source: 'chat' | 'ambient' | 'try'; length_s: number; created: number; plays: number; kept: boolean };

let bridge: AgenticComplexBridge;
let library: Row[];
let calls: Array<[string, string, unknown]>;
const toast = vi.fn();
const picked = vi.fn();
const render = (ui: ReactElement) => mount(<QueryClientProvider client={createQueryClient()}>{ui}</QueryClientProvider>);
const click = (el: Element) => act(async () => void fireEvent.click(el));

const row = (id: string, prompt: string, source: Row['source'], kept = false): Row => ({ id, prompt, source, length_s: 2.5, created: 0, plays: 0, kept });
const LONG = 'x'.repeat(200);

function routes(): MockRoute[] {
  const seen = (method: string, path: string, body: unknown) => calls.push([method, path, body]);
  const of = (id: string | undefined) => library.find((r) => r.id === id);
  return [
    { method: 'GET', path: '/motions/library', handler: () => ({ status: 200, body: { motions: library.map((r) => ({ ...r })), recent_limit: 10 } }) },
    {
      method: 'PUT', path: '/motions/library/:id', handler: ({ path, params, body }) => {
        seen('PUT', path, body);
        const r = of(params.id);
        if (!r) return { status: 404, body: { error: 'unknown_motion' } };
        r.kept = (body as { kept: boolean }).kept;
        return { status: 200, body: { ...r } };
      },
    },
    {
      method: 'DELETE', path: '/motions/library/:id', handler: ({ path, params }) => {
        seen('DELETE', path, undefined);
        library = library.filter((r) => r.id !== params.id);
        return { status: 204, body: null };
      },
    },
    { method: 'POST', path: '/motions/library/:id/play', handler: ({ path, body }) => (seen('POST', path, body), { status: 200, body: { accepted: true } }) },
  ];
}

beforeEach(() => {
  pluginsOn('motion_generation');
  library = [row('gm-000000000000000c', 'A girl waves', 'chat'), row('gm-000000000000000b', LONG, 'ambient'), row('gm-000000000000000a', 'A girl bows', 'try', true)];
  calls = [];
  bridge = createFakeBridge({ surface: 'main', still: true, routes: routes() });
  window.agenticComplex = bridge;
});
afterEach(() => {
  pluginsReset();
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.restoreAllMocks();
  toast.mockReset();
  picked.mockReset();
});

/** The page holds the pick, as Operator does. */
function Her() {
  const [selected, setSelected] = useState<string | null>(null);
  const onSelect = (m: { id: string; seconds: number } | null) => (picked(m), setSelected(m?.id ?? null));
  return <HerMotions character="si" stamp={0} toast={toast} selected={selected} onSelect={onSelect} />;
}

function Try() {
  const [selected, setSelected] = useState<string | null>(null);
  return <GenerateTry character="si" toast={toast} stamp={0} selected={selected} onSelect={(m) => setSelected(m?.id ?? null)} />;
}

const region = () => screen.getByRole('region', { name: '角色的动作' });
const list = () => screen.findByRole('list', { name: '最近' });
const items = () => within(region()).getAllByRole('listitem');
const ids = (name: string) => within(within(region()).getByRole('list', { name })).getAllByRole('listitem').map((el) => el.getAttribute('data-her-motion'));
const item = (id: string) => items().find((el) => el.getAttribute('data-her-motion') === id)!;
const head = (name: string) => within(region()).getByRole('heading', { name }).parentElement!.textContent;

describe('角色的动作', () => {
  it('lists 收藏 then 最近, each newest first, with the kept count and the recent slots used', async () => {
    render(<Her />);
    await list();
    expect(within(region()).getAllByRole('heading').map((h) => h.textContent)).toEqual(['收藏', '最近']);
    expect(ids('收藏')).toEqual(['gm-000000000000000a']);
    expect(ids('最近')).toEqual(['gm-000000000000000c', 'gm-000000000000000b']);
    expect(head('收藏')).toContain('[1]');
    expect(head('最近')).toContain('[2/10]');
    expect(items().map((el) => el.getAttribute('data-source'))).toEqual(['try', 'chat', 'ambient']);
    const long = item('gm-000000000000000b');
    expect(within(long).getByTitle(LONG).textContent).toBe(LONG);
    expect(long.textContent).toContain('2.5 秒');
    expect(within(long).getByTitle('空闲时自己想的')).toBeTruthy();
    expect(within(item('gm-000000000000000a')).getByRole('button', { name: '取消收藏' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(long).getByRole('button', { name: '收藏' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('has no play key on a row: the row itself, 加入动作表 on a kept one, 收藏 and 删除', async () => {
    render(<Her />);
    await list();
    const keys = (id: string) => within(item(id)).getAllByRole('button').map((b) => b.getAttribute('aria-label') ?? 'row');
    expect(keys('gm-000000000000000a')).toEqual(['row', '加入动作表', '取消收藏', '删除']);
    for (const id of ['gm-000000000000000c', 'gm-000000000000000b']) expect(keys(id)).toEqual(['row', '收藏', '删除']);
  });

  it('adds a kept motion to the 动作表 under its words and says so, or why not', async () => {
    const add = vi.spyOn(bridge.character, 'addHerMotion');
    render(<Her />);
    await list();
    const key = () => within(item('gm-000000000000000a')).getByRole('button', { name: '加入动作表' });
    await click(key());
    expect(add).toHaveBeenCalledWith('si', 'gm-000000000000000a', 'A girl bows');
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith('「A girl bows」已加入动作表'));
    expect(key().hasAttribute('disabled')).toBe(false);
    await click(key());
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith('没能加入动作表：该动作已导入', { severity: 'danger' }));
    expect(calls).toEqual([]);
  });

  it('leaves out a group that has nothing', async () => {
    library = library.filter((r) => !r.kept);
    render(<Her />);
    await list();
    expect(within(region()).getAllByRole('heading').map((h) => h.textContent)).toEqual(['最近']);
    cleanup();

    library = [row('gm-000000000000000a', 'A girl bows', 'try', true)];
    render(<Her />);
    await screen.findByRole('list', { name: '收藏' });
    expect(within(region()).getAllByRole('heading').map((h) => h.textContent)).toEqual(['收藏']);
  });

  it('a row press picks it for the bar and plays it on the live preview', async () => {
    const preview = vi.spyOn(bridge.avatar.preview, 'playGenerated');
    render(<Her />);
    await list();
    const waves = () => within(item('gm-000000000000000c')).getByRole('button', { name: /A girl waves/ });
    await click(waves());
    expect(preview).toHaveBeenCalledWith('gm-000000000000000c');
    expect(picked).toHaveBeenLastCalledWith({ id: 'gm-000000000000000c', seconds: 2.5 });
    expect(waves().getAttribute('aria-pressed')).toBe('true');
    await click(within(item('gm-000000000000000a')).getByRole('button', { name: /A girl bows/ }));
    expect(picked).toHaveBeenLastCalledWith({ id: 'gm-000000000000000a', seconds: 2.5 });
    expect(waves().getAttribute('aria-pressed')).toBe('false');
    expect(calls).toEqual([]);
  });

  it('reads again when a row press finds its motion gone, so the row agentd let go leaves the list', async () => {
    vi.spyOn(bridge.avatar.preview, 'playGenerated').mockRejectedValue(new Error('gone'));
    render(<Her />);
    await list();
    library = library.filter((r) => r.id !== 'gm-000000000000000b');
    await click(within(item('gm-000000000000000b')).getByRole('button', { name: /x{200}/ }));
    await waitFor(() => expect(ids('最近')).toEqual(['gm-000000000000000c']));
    expect(toast).toHaveBeenCalled();
  });

  it('keeps a motion, which then moves to 收藏', async () => {
    render(<Her />);
    await list();
    await click(within(item('gm-000000000000000b')).getByRole('button', { name: '收藏' }));
    expect(calls).toEqual([['PUT', '/motions/library/gm-000000000000000b', { kept: true }]]);
    await waitFor(() => expect(ids('收藏')).toEqual(['gm-000000000000000b', 'gm-000000000000000a']));
    expect(ids('最近')).toEqual(['gm-000000000000000c']);
    expect(head('最近')).toContain('[1/10]');
  });

  it('deletes a motion only after the confirm', async () => {
    render(<Her />);
    await list();
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: '删除' }));
    const dialog = screen.getByRole('dialog');
    expect(calls).toEqual([]);
    await click(within(dialog).getByRole('button', { name: '删除' }));
    expect(calls).toEqual([['DELETE', '/motions/library/gm-000000000000000c', undefined]]);
    await waitFor(() => expect(items()).toHaveLength(2));
  });

  it('drops the pick when the picked motion is deleted, so the bar never plays a gone one', async () => {
    render(<Her />);
    await list();
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: /A girl waves/ }));
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: '删除' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(picked).toHaveBeenLastCalledWith(null));
  });

  it('says so in one line when there is none', async () => {
    library = [];
    render(<Her />);
    expect((await screen.findByRole('status')).textContent).toContain('角色还没有自己的动作');
    expect(screen.queryByRole('list')).toBeNull();
  });
});

const record = (mode: ServiceRecord['mode']): ServiceRecord => ({ mode, url: 'http://127.0.0.1:48830', ssh_host: '', start_script: '', command: [], cwd: '' });
const motionOn = () => vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts: record('off'), tts_api: record('off'), tts_openai: record('off'), motion: record('url'), mocap: record('off'), llm: record('off') });

describe('角色的动作 under 生成', () => {
  it('shows under the try block and reads again once a try made a motion, which it picks', async () => {
    motionOn();
    render(<Try />);
    await list();
    expect(items()).toHaveLength(3);
    vi.spyOn(bridge.motion, 'tryGenerate').mockImplementation(async () => {
      library = [row('gm-000000000000000d', '转一圈', 'try'), ...library];
      return { ok: true, id: 'gm-000000000000000d', seconds: 2.5 };
    });
    fireEvent.change(screen.getByRole('textbox', { name: '动作描述' }), { target: { value: '转一圈' } });
    await click(screen.getByRole('button', { name: /(^|\s)生成$/ }));
    await waitFor(() => expect(items()).toHaveLength(4));
    expect(ids('最近')[0]).toBe('gm-000000000000000d');
    expect(within(item('gm-000000000000000d')).getByRole('button', { name: /转一圈/ }).getAttribute('aria-pressed')).toBe('true');
  });

  it('is not shown while 动作生成 is off or no motion model is connected', async () => {
    pluginsReset();
    motionOn();
    render(<Try />);
    await screen.findByRole('button', { name: /去开启/ });
    expect(screen.queryByRole('region', { name: '角色的动作' })).toBeNull();
    cleanup();

    vi.restoreAllMocks();
    pluginsOn('motion_generation');
    render(<Try />);
    await screen.findByRole('button', { name: /去连接/ });
    expect(screen.queryByRole('region', { name: '角色的动作' })).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });
});
