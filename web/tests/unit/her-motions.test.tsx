// 角色页 动作 →「生成」's list of the character's own motions: kept ones first, a row on the preview, 让角色做一次, 收藏 and 删除
// through agentd's motion library, a refused play in a toast, and nothing of it while the plug-in or the model is off.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, ServiceRecord } from '../../src/bridge/protocol';
import type { MockResponse, MockRoute } from '../../src/mock';
import { GenerateTry } from '../../src/pages/character/GenerateTry';
import { HerMotions } from '../../src/pages/character/HerMotions';
import { pluginsOn, pluginsReset } from './plugins';

type Row = { id: string; prompt: string; source: 'chat' | 'ambient' | 'try'; length_s: number; created: number; plays: number; kept: boolean };

let bridge: AgenticComplexBridge;
let library: Row[];
let calls: Array<[string, string, unknown]>;
let play: MockResponse;
const toast = vi.fn();
const click = (el: Element) => act(async () => void fireEvent.click(el));

const row = (id: string, prompt: string, source: Row['source'], kept = false): Row => ({ id, prompt, source, length_s: 2.5, created: 0, plays: 0, kept });
const LONG = 'x'.repeat(200);

function routes(): MockRoute[] {
  const seen = (method: string, path: string, body: unknown) => calls.push([method, path, body]);
  const of = (id: string | undefined) => library.find((r) => r.id === id);
  return [
    { method: 'GET', path: '/motions/library', handler: () => ({ status: 200, body: { motions: library.map((r) => ({ ...r })) } }) },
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
    { method: 'POST', path: '/motions/library/:id/play', handler: ({ path, body }) => (seen('POST', path, body), play) },
  ];
}

beforeEach(() => {
  pluginsOn('motion_generation');
  library = [row('gm-000000000000000c', 'A girl waves', 'chat'), row('gm-000000000000000b', LONG, 'ambient'), row('gm-000000000000000a', 'A girl bows', 'try', true)];
  calls = [];
  play = { status: 200, body: { accepted: true } };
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
});

const list = () => screen.findByRole('list', { name: '角色的动作' });
const items = () => within(screen.getByRole('list', { name: '角色的动作' })).getAllByRole('listitem');
const item = (id: string) => items().find((el) => el.getAttribute('data-her-motion') === id)!;

describe('角色的动作', () => {
  it('lists kept motions first, each with its words, its length and where it came from', async () => {
    render(<HerMotions character="si" stamp={0} toast={toast} />);
    await list();
    expect(items().map((el) => el.getAttribute('data-her-motion'))).toEqual(['gm-000000000000000a', 'gm-000000000000000c', 'gm-000000000000000b']);
    expect(items().map((el) => el.getAttribute('data-source'))).toEqual(['try', 'chat', 'ambient']);
    const long = item('gm-000000000000000b');
    expect(within(long).getByTitle(LONG).textContent).toBe(LONG);
    expect(long.textContent).toContain('2.5 秒');
    expect(within(long).getByTitle('空闲时自己想的')).toBeTruthy();
    expect(within(item('gm-000000000000000a')).getByRole('button', { name: '取消收藏' }).getAttribute('aria-pressed')).toBe('true');
    expect(within(long).getByRole('button', { name: '收藏' }).getAttribute('aria-pressed')).toBe('false');
  });

  it('plays a row on the live preview', async () => {
    const preview = vi.spyOn(bridge.avatar.preview, 'playGenerated');
    render(<HerMotions character="si" stamp={0} toast={toast} />);
    await list();
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: /A girl waves/ }));
    expect(preview).toHaveBeenCalledWith('gm-000000000000000c');
    expect(within(item('gm-000000000000000c')).getByRole('button', { name: /A girl waves/ }).getAttribute('aria-pressed')).toBe('true');
  });

  it('keeps a motion, which then sorts first', async () => {
    render(<HerMotions character="si" stamp={0} toast={toast} />);
    await list();
    await click(within(item('gm-000000000000000b')).getByRole('button', { name: '收藏' }));
    expect(calls).toEqual([['PUT', '/motions/library/gm-000000000000000b', { kept: true }]]);
    await waitFor(() => expect(items().map((el) => el.getAttribute('data-her-motion'))).toEqual(['gm-000000000000000b', 'gm-000000000000000a', 'gm-000000000000000c']));
    expect(items().map((el) => el.getAttribute('data-kept'))).toEqual(['true', 'true', null]);
  });

  it('deletes a motion only after the confirm', async () => {
    render(<HerMotions character="si" stamp={0} toast={toast} />);
    await list();
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: '删除' }));
    const dialog = screen.getByRole('dialog');
    expect(calls).toEqual([]);
    await click(within(dialog).getByRole('button', { name: '删除' }));
    expect(calls).toEqual([['DELETE', '/motions/library/gm-000000000000000c', undefined]]);
    await waitFor(() => expect(items()).toHaveLength(2));
  });

  it('has the character do one once on the desktop, and says why when she would not', async () => {
    render(<HerMotions character="si" stamp={0} toast={toast} />);
    await list();
    await click(within(item('gm-000000000000000a')).getByRole('button', { name: '让角色做一次' }));
    expect(calls).toEqual([['POST', '/motions/library/gm-000000000000000a/play', undefined]]);
    expect(toast).not.toHaveBeenCalled();
    play = { status: 200, body: { accepted: false, reason: 'busy' } };
    await click(within(item('gm-000000000000000a')).getByRole('button', { name: '让角色做一次' }));
    await waitFor(() => expect(toast).toHaveBeenCalledWith('角色没能做这个动作：角色正忙，稍后再试', { severity: 'danger' }));
    play = { status: 409, body: { error: 'plugin_off' } };
    await click(within(item('gm-000000000000000a')).getByRole('button', { name: '让角色做一次' }));
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith('角色没能做这个动作：动作生成已关闭', { severity: 'danger' }));
  });

  it('says so in one line when there is none', async () => {
    library = [];
    render(<HerMotions character="si" stamp={0} toast={toast} />);
    expect((await screen.findByRole('status')).textContent).toContain('角色还没有自己的动作');
    expect(screen.queryByRole('list')).toBeNull();
  });
});

const record = (mode: ServiceRecord['mode']): ServiceRecord => ({ mode, url: 'http://127.0.0.1:48830', ssh_host: '', start_script: '', command: [], cwd: '' });
const motionOn = () => vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts: record('off'), tts_api: record('off'), tts_openai: record('off'), motion: record('url'), mocap: record('off'), llm: record('off') });

describe('角色的动作 under 生成', () => {
  it('shows under the try block and reads again once a try made a motion', async () => {
    motionOn();
    render(<GenerateTry character="si" toast={toast} />);
    await list();
    expect(items()).toHaveLength(3);
    vi.spyOn(bridge.motion, 'tryGenerate').mockImplementation(async () => {
      library = [row('gm-000000000000000d', '转一圈', 'try'), ...library];
      return { ok: true, id: 'gm-000000000000000d', seconds: 2.5 };
    });
    fireEvent.change(screen.getByRole('textbox', { name: '动作描述' }), { target: { value: '转一圈' } });
    await click(screen.getByRole('button', { name: /(^|\s)生成$/ }));
    await waitFor(() => expect(items()).toHaveLength(4));
  });

  it('is not shown while 动作生成 is off or no motion model is connected', async () => {
    pluginsReset();
    motionOn();
    render(<GenerateTry character="si" toast={toast} />);
    await screen.findByRole('button', { name: /去开启/ });
    expect(screen.queryByRole('region', { name: '角色的动作' })).toBeNull();
    cleanup();

    vi.restoreAllMocks();
    pluginsOn('motion_generation');
    render(<GenerateTry character="si" toast={toast} />);
    await screen.findByRole('button', { name: /去连接/ });
    expect(screen.queryByRole('region', { name: '角色的动作' })).toBeNull();
    expect(screen.getAllByRole('button')).toHaveLength(1);
  });
});
