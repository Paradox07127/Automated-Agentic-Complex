import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render as mount, screen, waitFor, within } from '@testing-library/react';
import { type ReactElement, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { MockRoute } from '../../src/mock';
import { GenerateTry } from '../../src/pages/character/GenerateTry';
import { HerMotions } from '../../src/pages/character/HerMotions';
import { pluginsOn, pluginsReset } from './plugins';
import type { ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';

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
  const onSelect = (m: { id: string; seconds: number; prompt: string } | null) => (picked(m), setSelected(m?.id ?? null));
  return <HerMotions character="si" stamp={0} toast={toast} selected={selected} onSelect={onSelect} />;
}

function Try() {
  const [selected, setSelected] = useState<string | null>(null);
  return <GenerateTry character="si" toast={toast} stamp={0} selected={selected} onSelect={(m) => setSelected(m?.id ?? null)} />;
}

const region = () => screen.getByRole('region', { name: '角色的动作' });
const group = (name: '收藏' | '最近') => within(region()).getByRole('radio', { name: new RegExp(`^${name} `) });
/** Shows that group and waits for its list. */
const show = async (name: '收藏' | '最近') => {
  await screen.findByRole('radiogroup', { name: '收藏或最近' });
  // A two-way switch flips on a press of the lit side too.
  if (group(name).getAttribute('aria-checked') !== 'true') await click(group(name));
  return screen.findByRole('list', { name });
};
const list = () => show('最近');
const items = () => within(region()).getAllByRole('listitem');
const ids = (name: string) => within(within(region()).getByRole('list', { name })).getAllByRole('listitem').map((el) => el.getAttribute('data-her-motion'));
const item = (id: string) => items().find((el) => el.getAttribute('data-her-motion') === id)!;

describe('角色的动作', () => {
  it('adds a kept motion to the 动作库 under its words and says so, or why not', async () => {
    const add = vi.spyOn(bridge.character, 'addHerMotion');
    render(<Her />);
    await show('收藏');
    const key = () => within(item('gm-000000000000000a')).getByRole('button', { name: '加入动作库' });
    await click(key());
    expect(add).toHaveBeenCalledWith('si', 'gm-000000000000000a', 'A girl bows');
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith('「A girl bows」已加入动作库'));
    expect(key().getAttribute('aria-disabled')).toBeNull();
    await click(key());
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith('加入动作库失败：该动作已导入', { severity: 'danger' }));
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

  it('deletes a motion only after the confirm', async () => {
    render(<Her />);
    await list();
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: '删除' }));
    const dialog = screen.getByRole('dialog');
    expect(calls).toEqual([]);
    await click(within(dialog).getByRole('button', { name: '删除' }));
    expect(calls).toEqual([['DELETE', '/motions/library/gm-000000000000000c', undefined]]);
    await waitFor(() => expect(items()).toHaveLength(1));
  });

  it('drops the pick when the picked motion is deleted, so the bar never plays a gone one', async () => {
    render(<Her />);
    await list();
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: /A girl waves/ }));
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: '删除' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }));
    await waitFor(() => expect(picked).toHaveBeenLastCalledWith(null));
  });

  it('keeps the row picked while a delete of another one was out', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    bridge = createFakeBridge({
      surface: 'main',
      still: true,
      routes: routes().map((r) => (r.method === 'DELETE' ? { ...r, handler: async (req) => (await held, r.handler(req)) } : r)),
    });
    window.agenticComplex = bridge;
    render(<Her />);
    await list();
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: /A girl waves/ }));
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: '删除' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }));
    await click(within(item('gm-000000000000000b')).getByRole('button', { name: /x{200}/ }));
    await act(async () => release());
    await waitFor(() => expect(ids('最近')).toEqual(['gm-000000000000000b']));
    expect(picked).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'gm-000000000000000b' }));
  });

  it('drops the pick once a read no longer lists it, as agentd lets an old recent one go unsaid', async () => {
    render(<Her />);
    await list();
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: /A girl waves/ }));
    library = library.filter((r) => r.id !== 'gm-000000000000000c');
    await click(within(item('gm-000000000000000b')).getByRole('button', { name: '收藏' }));
    await waitFor(() => expect(picked).toHaveBeenLastCalledWith(null));
  });

  it('names the shared reason when a row\'s play is refused with a known code', async () => {
    vi.spyOn(bridge.avatar.preview, 'playGenerated').mockRejectedValue({ code: 'connection_lost' });
    render(<Her />);
    await list();
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: /A girl waves/ }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('播放生成的动作未完成：app 与角色画面的连接中断了，稍后重试；app 会自动重连', { severity: 'danger' }));
  });
});

const record = (mode: ServiceRecord['mode']): ServiceRecord => ({ mode, url: 'http://127.0.0.1:48830', ssh_host: '', start_script: '', command: [], cwd: '' });
const motionOn = () => vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts: record('off'), tts_api: record('off'), tts_openai: record('off'), tts_breeze: record('off'), motion: record('url'), mocap: record('off'), llm: record('off') });

describe('角色的动作 under 生成', () => {
  it('stays readable and deletable while 动作生成 is off, as the saved motions are the user\'s', async () => {
    pluginsReset();
    const read = motionOn();
    render(<Try />);
    await screen.findByRole('button', { name: /前往开启/ });
    // Off says where to turn it on and asks no service.
    expect(read).not.toHaveBeenCalled();
    expect(screen.getByText('已关闭：请在「功能」开启「动作生成」', { selector: 'p' })).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
    // agentd refuses play, keep and add while it is off: the row is no button, and its keys are off.
    const add = vi.spyOn(bridge.character, 'addHerMotion');
    const play = vi.spyOn(bridge.avatar.preview, 'playGenerated');
    await show('收藏');
    const kept = item('gm-000000000000000a');
    expect(within(kept).queryByRole('button', { name: /A girl bows/ })).toBeNull();
    for (const name of ['加入动作库', '取消收藏']) {
      const key = within(kept).getByRole('button', { name });
      expect(key.getAttribute('aria-disabled')).toBe('true');
      await click(key);
    }
    expect(add).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
    await list();
    expect(within(item('gm-000000000000000c')).getByRole('button', { name: '收藏' }).getAttribute('aria-disabled')).toBe('true');
    expect(calls).toEqual([]);
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: '删除' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }));
    expect(calls).toEqual([['DELETE', '/motions/library/gm-000000000000000c', undefined]]);
    await waitFor(() => expect(items()).toHaveLength(1));
  });

  it('is not shown while no motion model is connected', async () => {
    pluginsOn('motion_generation');
    render(<Try />);
    await screen.findByRole('button', { name: /前往连接/ });
    expect(screen.queryByRole('region', { name: '角色的动作' })).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.getByText('尚未连接动作生成服务')).toBeTruthy();
  });
});
