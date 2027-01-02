import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render as mount, screen, waitFor, within } from '@testing-library/react';
import { type ReactElement, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import type { MockRoute } from '../../src/mock';
import type { Toast } from '../../src/shell/feedback';
import { componentsBody } from '../../src/mock/components';
import { useLivePreview } from '../../src/features/character/usePreview';
import { GenerateTry } from '../../src/pages/character/GenerateTry';
import { HerMotions } from '../../src/pages/character/HerMotions';
import { toast as pushToast, ToastHost } from '../../src/shell/toast';
import { hashQuery } from '../../src/ui/pageQuery';
import { isDisabled } from './dom';
import { pluginsOn, pluginsReset } from './plugins';
import type { StartInstalls, WireComponentJob } from '../../../protocol/ui-bridge/components.mts';
import type { ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';

type Row = { id: string; prompt: string; title: string; travels: boolean; action: string | null; source: 'chat' | 'ambient' | 'try'; length_s: number; created: number; plays: number; kept: boolean; playable: boolean; checks: string[] };

let bridge: AgenticComplexBridge;
let library: Row[];
let calls: Array<[string, string, unknown]>;
const toast = () => {};
const picked = vi.fn();
const shownInTable = vi.fn();
const inQuery = (ui: ReactElement, client = createQueryClient()) => <QueryClientProvider client={client}>{ui}</QueryClientProvider>;
const render = (ui: ReactElement) => mount(inQuery(ui));
const click = (el: Element) => act(async () => void fireEvent.click(el));

const row = (id: string, prompt: string, source: Row['source'], kept = false): Row => ({ id, prompt, title: prompt, travels: false, action: null, source, length_s: 2.5, created: 0, plays: 0, kept, playable: true, checks: [] });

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
        Object.assign(r, body);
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
  library = [row('gm-000000000000000c', 'A girl waves', 'chat'), row('gm-000000000000000b', 'A girl spins', 'ambient'), row('gm-000000000000000a', 'A girl bows', 'try', true)];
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
  picked.mockReset();
  shownInTable.mockReset();
});

/** The page holds the pick, as Operator does. */
function Her({ toast: say = toast }: { toast?: Toast }) {
  const [selected, setSelected] = useState<string | null>(null);
  const onSelect = (m: { id: string; prompt: string } | null) => (picked(m), setSelected(m?.id ?? null));
  return <HerMotions character="si" stamp={0} toast={say} selected={selected} onSelect={onSelect} onTable={shownInTable} />;
}

function PreviewStage() {
  const [el, setEl] = useState<HTMLDivElement | null>(null);
  useLivePreview(el, { character: 'si', action: undefined, blocked: false });
  return <div ref={setEl} data-preview-layer="" />;
}

const Try = ({ character = 'si' }) => <GenerateTry character={character} toast={toast} stamp={0} selected={null} onSelect={picked} onTable={shownInTable} />;

const region = () => screen.getByRole('region', { name: '角色的动作' });
const group = (name: '收藏' | '最近' | '导入') => within(region()).getByRole('radio', { name: new RegExp(`^${name} `) });
/** Shows that group and waits for its list. */
const show = async (name: '收藏' | '最近' | '导入') => {
  await screen.findByRole('radiogroup', { name: '收藏、最近或导入' });
  // A two-way switch flips on a press of the lit side too.
  if (group(name).getAttribute('aria-checked') !== 'true') await click(group(name));
  return screen.findByRole('list', { name });
};
const list = () => show('最近');
const items = () => within(region()).getAllByRole('listitem');
const item = (id: string) => items().find((el) => el.getAttribute('data-her-motion') === id)!;
/** Presses a row, which shows its keys, and plays it where it can play. */
const open = (id: string, name: RegExp) => click(within(item(id)).getByRole('button', { name }));

describe('角色的动作', () => {
  it('deletes a motion only after the confirm, and drops the pick on it', async () => {
    render(<Her />);
    await list();
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: /A girl waves/ }));
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: '删除' }));
    const dialog = screen.getByRole('dialog');
    expect(calls).toEqual([]);
    await click(within(dialog).getByRole('button', { name: '删除' }));
    expect(calls).toEqual([['DELETE', '/motions/library/gm-000000000000000c', undefined]]);
    await waitFor(() => expect(items()).toHaveLength(1));
    expect(picked).toHaveBeenLastCalledWith(null);
  });

  it('drops the pick once a read no longer lists it, as agentd lets an old recent one go unsaid', async () => {
    render(<Her />);
    await list();
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: /A girl waves/ }));
    library = library.filter((r) => r.id !== 'gm-000000000000000c');
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: '收藏' }));
    await waitFor(() => expect(picked).toHaveBeenLastCalledWith(null));
  });

  it('lists a motion once, says when it is in the motion library too, and takes it out of both with one confirm', async () => {
    library[1]!.action = 'generated_spin';
    const entry = (id: string, title: string, format: string) => ({ id, title, format, durationS: 3, warnings: [] });
    const imported = (title: string) => [entry('generated_spin', 'A girl spins', 'generated'), entry('bvh_walk', title, 'bvh')];
    const reads = vi.spyOn(bridge.character, 'listImportedMotions').mockResolvedValue({ ok: true, motions: imported('散步') });
    const remove = vi.spyOn(bridge.character, 'removeMotion').mockResolvedValue({ ok: true, id: 'generated_spin' });
    const rename = vi.spyOn(bridge.character, 'renameMotion').mockResolvedValue({ ok: true, id: 'bvh_walk', title: '慢走' });
    render(<Her />);
    await show('导入');
    expect(items().map((el) => el.getAttribute('data-her-motion'))).toEqual(['bvh_walk']);
    await click(within(items()[0]!).getByRole('button', { name: /散步/ }));
    expect(shownInTable).toHaveBeenCalledWith('bvh_walk');
    await click(within(items()[0]!).getByRole('button', { name: '重命名' }));
    fireEvent.change(within(screen.getByRole('dialog')).getByRole('textbox'), { target: { value: '慢走' } });
    reads.mockClear().mockResolvedValue({ ok: true, motions: imported('慢走') });
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '保存' }));
    expect(rename).toHaveBeenCalledWith('si', 'bvh_walk', '慢走');
    await within(region()).findByRole('button', { name: /慢走/ });
    expect(reads).toHaveBeenCalledTimes(1);
    await show('收藏');
    await open('gm-000000000000000b', /A girl spins/);
    const spin = within(item('gm-000000000000000b'));
    expect(spin.getByText(/已在动作库/)).toBeTruthy();
    expect(spin.queryByRole('button', { name: '加入动作库' })).toBeNull();
    await click(spin.getByRole('button', { name: '删除' }));
    expect(within(screen.getByRole('dialog')).getByText(/动作库里的都会删除/)).toBeTruthy();
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }));
    expect(remove).toHaveBeenCalledWith('si', 'generated_spin');
    expect(calls).toEqual([]);
  });

  it('keeps the notice of a rename that failed when the motion is kept, until it is renamed', async () => {
    render(<><Her toast={pushToast} /><ToastHost /></>);
    await list();
    const id = 'gm-000000000000000c';
    await open(id, /A girl waves/);
    const rename = async () => {
      await click(within(item(id)).getByRole('button', { name: '重命名' }));
      fireEvent.change(within(screen.getByRole('dialog')).getByRole('textbox'), { target: { value: '挥手' } });
      await click(within(screen.getByRole('dialog')).getByRole('button', { name: '保存' }));
    };
    const failure = () => screen.queryAllByText(/失败|没有|未能/).filter((el) => el.closest('[aria-live]'));
    vi.spyOn(bridge.agentd, 'request').mockRejectedValueOnce({ code: 'failed', detail: 'down' });
    await rename();
    await waitFor(() => expect(failure()).toHaveLength(1));
    await click(within(item(id)).getByRole('button', { name: '收藏' }));
    await waitFor(() => expect(library.find((r) => r.id === id)?.kept).toBe(true));
    expect(failure()).toHaveLength(1);
    await show('收藏');
    await rename();
    await waitFor(() => expect(failure()).toHaveLength(0));
  });

  it('puts a recent motion into her table without making it a favorite, and holds its other keys until it is there', async () => {
    const id = 'gm-000000000000000c';
    let done!: (r: Awaited<ReturnType<typeof bridge.character.addHerMotion>>) => void;
    vi.spyOn(bridge.character, 'addHerMotion').mockReturnValue(new Promise((r) => (done = r)));
    render(<Her />);
    await list();
    await open(id, /A girl waves/);
    await click(within(item(id)).getByRole('button', { name: '放进…' }));
    const off = () => ['收藏', '重命名', '删除'].map((name) => isDisabled(within(item(id)).getByRole('button', { name })));
    expect(off()).toEqual([true, true, true]);
    await act(async () => done({ ok: false, reason: 'internal', detail: '' }));
    expect(off()).toEqual([false, false, false]);
    expect(calls).toEqual([]);
  });

  it('leaves a motion made for an older body only to delete', async () => {
    library[0]!.playable = false;
    render(<Her />);
    await list();
    const play = vi.spyOn(bridge.avatar.preview, 'playGenerated');
    await open('gm-000000000000000c', /A girl waves/);
    expect(play).not.toHaveBeenCalled();
    const old = within(item('gm-000000000000000c'));
    expect(old.getByRole('button', { name: '收藏' }).getAttribute('aria-disabled')).toBe('true');
    expect(old.getByRole('button', { name: '删除' }).getAttribute('aria-disabled')).not.toBe('true');
  });

  it('keeps the row picked while a delete of another one was out', async () => {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    const request = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => (method === 'DELETE' && (await held), request(method, path, body)));
    render(<Her />);
    await list();
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: /A girl waves/ }));
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: '删除' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }));
    await click(within(item('gm-000000000000000b')).getByRole('button', { name: /A girl spins/ }));
    await act(async () => release());
    await waitFor(() => expect(items()).toHaveLength(1));
    expect(picked).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'gm-000000000000000b' }));
  });

  it('holds the keys of each motion being changed until the list shows the change, and reads no list for a character left meanwhile', async () => {
    library[1]!.kept = true;
    const held: Array<() => void> = [];
    const request = bridge.agentd.request.bind(bridge.agentd);
    vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body) => {
      if (method === 'PUT') await new Promise<void>((r) => held.push(r));
      return request(method, path, body);
    });
    render(<Her />);
    await show('收藏');
    const star = () => within(region()).getByRole('button', { name: '取消收藏' });
    await open('gm-000000000000000a', /A girl bows/);
    await click(star());
    await open('gm-000000000000000b', /A girl spins/);
    await click(star());
    await open('gm-000000000000000a', /A girl bows/);
    expect(isDisabled(star())).toBe(true);
    await act(async () => held[1]!());
    await waitFor(() => expect(items()).toHaveLength(1));
    expect(isDisabled(star())).toBe(true);
    cleanup();
    vi.mocked(bridge.agentd.request).mockClear();
    await act(async () => held[0]!());
    await act(async () => {});
    expect(vi.mocked(bridge.agentd.request).mock.calls).toEqual([]);
  });

  it('says when the preview is not there to play a motion, and nothing when the page or a newer one took it away', async () => {
    const say = vi.fn();
    const answers: Array<(on: boolean) => void> = [];
    vi.spyOn(bridge.avatar.preview, 'playGenerated').mockImplementation(() => new Promise((r) => answers.push(r)));
    const show = vi.spyOn(bridge.avatar.preview, 'show').mockResolvedValue(true);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 360));
    const page = (stage: boolean) => inQuery(<>{stage && <PreviewStage />}<Her toast={say} /></>, client);
    const client = createQueryClient();
    const { rerender } = mount(page(true));
    await list();
    await waitFor(() => expect(show).toHaveBeenCalled());
    await open('gm-000000000000000c', /A girl waves/);
    await open('gm-000000000000000b', /A girl spins/);
    await act(async () => answers[0]!(false));
    rerender(page(false));
    await act(async () => answers[1]!(false));
    expect(say).not.toHaveBeenCalled();
    await open('gm-000000000000000b', /A girl spins/);
    await act(async () => answers[2]!(false));
    expect(say.mock.calls).toEqual([['舞台预览未显示，无法播放', { severity: 'warning' }]]);
  });
});

const record = (mode: ServiceRecord['mode']): ServiceRecord => ({ mode, url: 'http://127.0.0.1:48830', command: [], cwd: '' });
const motionOn = () => vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts_api: record('off'), tts_openai: record('off'), tts_breeze: record('off'), motion: record('url'), mocap: record('off'), llm: record('off') });

describe('角色的动作 under 生成', () => {
  it('stays readable and deletable while 动作生成 is off, as the saved motions are the user\'s', async () => {
    pluginsReset();
    const read = motionOn();
    render(<Try />);
    await screen.findByRole('button', { name: /前往开启/ });
    expect(read).not.toHaveBeenCalled();
    // agentd refuses play and add while it is off: the row only opens, and its key is off.
    const add = vi.spyOn(bridge.character, 'addHerMotion');
    const play = vi.spyOn(bridge.avatar.preview, 'playGenerated');
    await show('收藏');
    const kept = item('gm-000000000000000a');
    await open('gm-000000000000000a', /A girl bows/);
    const key = within(kept).getByRole('button', { name: '加入动作库' });
    expect(key.getAttribute('aria-disabled')).toBe('true');
    await click(key);
    expect(add).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
    await list();
    expect(calls).toEqual([]);
    await open('gm-000000000000000c', /A girl waves/);
    await click(within(item('gm-000000000000000c')).getByRole('button', { name: '删除' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }));
    expect(calls).toEqual([['DELETE', '/motions/library/gm-000000000000000c', undefined]]);
    await waitFor(() => expect(items()).toHaveLength(1));
  });

  it('plays and deletes the saved motions while no service is set', async () => {
    vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts_api: record('off'), tts_openai: record('off'), tts_breeze: record('off'), motion: record('off'), mocap: record('off'), llm: record('off') });
    const play = vi.spyOn(bridge.avatar.preview, 'playGenerated').mockResolvedValue(undefined as never);
    render(<Try />);
    await screen.findByRole('button', { name: /连接/ });
    await show('收藏');
    await click(within(item('gm-000000000000000a')).getByRole('button', { name: /A girl bows/ }));
    expect(play).toHaveBeenCalledWith('gm-000000000000000a');
    await click(within(item('gm-000000000000000a')).getByRole('button', { name: '删除' }));
    await click(within(screen.getByRole('dialog')).getByRole('button', { name: '删除' }));
    expect(calls).toEqual([['DELETE', '/motions/library/gm-000000000000000a', undefined]]);
  });

  it('offers a connection without a local build, then installation, update and generation as each becomes available', async () => {
    const body = componentsBody();
    bridge = createFakeBridge({ surface: 'main', still: true, routes: [...routes(), { method: 'GET', path: '/components', handler: () => ({ status: 200, body }) }] });
    window.agenticComplex = bridge;
    const available = body.available;
    body.available = [];
    render(<Try />);
    await click(await screen.findByRole('button', { name: /前往连接/ }));
    expect(screen.getByText(/还没有发布适合这台电脑的版本/)).toBeTruthy();
    expect(hashQuery().get('focus')).toBe('set-svc_motion');
    cleanup();
    body.available = available;
    render(<Try />);
    await click(await screen.findByRole('button', { name: /前往安装/ }));
    expect(hashQuery().get('focus')).toBe('set-comp_service.motion');
    cleanup();
    const install = (version: string) => { body.store.installed = [{ id: 'service.motion', version, bytes: 1, platform: 'macos-arm64', broken: null }]; };
    install('1.1');
    let tell = (_: StartInstalls) => {};
    const { onRuntime } = bridge.app;
    bridge.app.onRuntime = (cb) => onRuntime((s) => { tell = (installs) => cb({ ...s, installs }); tell({ 'service.motion': job }); });
    const job: WireComponentJob = { id: 'service.motion', version: '1.2', state: 'downloading', fraction: 0, bytes: null, reason: null };
    render(<Try />);
    await click(await screen.findByRole('button', { name: /前往更新/ }));
    expect(screen.getByText(/已装的动作组件和现在的应用不合用/)).toBeTruthy();
    install('1.2');
    act(() => tell({}));
    expect(await screen.findByRole('textbox', { name: '动作描述' })).toBeTruthy();
  });

  it('takes 300 characters as agentd counts them, and cuts what goes over at the words put in', async () => {
    motionOn();
    render(<Try />);
    const box = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: '动作描述' });
    const type = (value: string) => fireEvent.change(box, { target: { value } });
    expect(box.hasAttribute('maxlength')).toBe(false);
    type('👋'.repeat(300));
    expect([...box.value]).toHaveLength(300);
    type('👋'.repeat(310));
    expect(box.value).toBe('👋'.repeat(300));
    fireEvent.compositionStart(box);
    type(`${'挥'.repeat(300)}shou`);
    expect(box.value).toHaveLength(304);
    fireEvent.compositionEnd(box);
    expect(box.value).toBe('挥'.repeat(300));
  });

  it('makes a clip from the words, picks it and plays it once; one that lands after the character changed or the section was left is dropped, and one that lands in a hidden window is not played', async () => {
    motionOn();
    let answer: (r: { ok: true; id: string; seconds: number; odd: boolean }) => void = () => {};
    const generate = vi.spyOn(bridge.motion, 'tryGenerate').mockImplementation(() => new Promise((r) => (answer = r)));
    const play = vi.spyOn(bridge.avatar.preview, 'playGenerated').mockResolvedValue(undefined as never);
    const client = createQueryClient();
    const { rerender } = mount(inQuery(<Try />, client));
    const key = () => screen.getByRole('button', { name: /(^|\s)生成$/ });
    fireEvent.change(await screen.findByRole('textbox', { name: '动作描述' }), { target: { value: '  开心地挥手 ' } });
    await click(key());
    expect(generate).toHaveBeenCalledWith('开心地挥手');
    await act(async () => answer({ ok: true, id: 'gm-a', seconds: 4, odd: false }));
    expect(play.mock.calls).toEqual([['gm-a']]);
    expect(picked.mock.calls).toEqual([[{ id: 'gm-a', prompt: '开心地挥手' }]]);
    await click(key());
    rerender(inQuery(<Try character="voice_a" />, client));
    await act(async () => answer({ ok: true, id: 'gm-b', seconds: 4, odd: false }));
    expect(play).toHaveBeenCalledTimes(1);
    expect(picked).toHaveBeenCalledTimes(1);
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    await click(key());
    await act(async () => answer({ ok: true, id: 'gm-c', seconds: 4, odd: false }));
    expect(picked).toHaveBeenCalledTimes(2);
    expect(play).toHaveBeenCalledTimes(1);
    await click(key());
    cleanup();
    await act(async () => answer({ ok: true, id: 'gm-d', seconds: 4, odd: false }));
    expect(picked).toHaveBeenCalledTimes(2);
  });

  it('picks a clip that came out odd without playing it, says so there and in the list, and plays it by hand', async () => {
    motionOn();
    library[0]!.checks = ['floor'];
    vi.spyOn(bridge.motion, 'tryGenerate').mockResolvedValue({ ok: true, id: library[0]!.id, seconds: 4, odd: true });
    const play = vi.spyOn(bridge.avatar.preview, 'playGenerated').mockResolvedValue(undefined as never);
    render(<Try />);
    fireEvent.change(await screen.findByRole('textbox', { name: '动作描述' }), { target: { value: '挥手' } });
    await click(screen.getByRole('button', { name: /(^|\s)生成$/ }));
    expect(await within(await screen.findByRole('group', { name: '生成的动作' })).findByText(/有点怪.*手动播放/)).toBeTruthy();
    expect(picked).toHaveBeenLastCalledWith({ id: library[0]!.id, prompt: '挥手' });
    expect(play).not.toHaveBeenCalled();
    await list();
    expect(within(item(library[1]!.id)).queryByText('有点怪')).toBeNull();
    expect(within(item(library[0]!.id)).getByText('有点怪')).toBeTruthy();
    await open(library[0]!.id, /A girl waves/);
    expect(play).toHaveBeenCalledWith(library[0]!.id);
  });
});
