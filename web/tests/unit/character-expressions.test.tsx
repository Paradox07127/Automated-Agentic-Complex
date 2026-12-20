// 角色页 动作 →「表情」and「生成」: the expression list's Chinese names, search, hold and release; 生成试播's clip, its failure and
// the one 去连接 key without a motion model.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { AgenticComplexBridge, ServiceRecord } from '../../src/bridge/protocol';
import { ExpressionList, expressionLabel } from '../../src/pages/character/ExpressionList';
import { GenerateTry } from '../../src/pages/character/GenerateTry';
import { isDisabled } from './dom';
import { pluginsOn, pluginsReset } from './plugins';

let bridge: AgenticComplexBridge;
const toast = vi.fn();
const click = (el: Element) => act(async () => void fireEvent.click(el));

beforeEach(() => {
  pluginsOn('motion_generation');
  bridge = createFakeBridge({ surface: 'main', still: true });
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

function Expressions() {
  const [playing, setPlaying] = useState<string | null>(null);
  const [client] = useState(createQueryClient);
  return (
    <QueryClientProvider client={client}>
      <ExpressionList character="si" playing={playing} onPlaying={setPlaying} toast={toast} />
    </QueryClientProvider>
  );
}

const rows = () => within(screen.getByRole('list', { name: '表情' })).getAllByRole('listitem');
const row = (name: string) => within(screen.getByRole('list', { name: '表情' })).getByRole('button', { name });

describe('表情', () => {
  it('names each emotion pose in Chinese with its size and take, and keeps an unknown key as it is', () => {
    expect(['happym', 'surprisedlb', 'seriousa', 'sleepy', 'happysquinta', 'afraids', 'thinksi01'].map(expressionLabel)).toEqual(
      ['开心·中', '惊讶·强 B', '严肃', '困倦', '眯眼笑', '害怕·轻', 'thinksi01']);
  });

  it('an empty key and a key named like an Object member stay as they are', () => {
    expect(['', 'constructor', 'toString'].map(expressionLabel)).toEqual(['', 'constructor', 'toString']);
  });

  it('a row with no emotion key is named by its pose, and search ignores case on both', async () => {
    vi.spyOn(bridge.character, 'expressions').mockResolvedValue([
      { id: 'data_facialmorph_emotion_', name: '' },
      { id: 'data_facialmorph_emotion_WinkLeft', name: 'WinkLeft' },
    ]);
    render(<Expressions />);
    await screen.findByRole('list', { name: '表情' });
    expect(rows().map((r) => r.textContent)).toEqual(['data_facialmorph_emotion_', 'WinkLeft']);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索表情' }), { target: { value: 'WinkLeft' } });
    expect(rows().map((r) => r.textContent)).toEqual(['WinkLeft']);
  });

  it('lists her expressions by Chinese name and keeps those whose name or key has the search word', async () => {
    render(<Expressions />);
    await screen.findByRole('list', { name: '表情' });
    expect(rows()).toHaveLength(20);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索表情' }), { target: { value: '难过' } });
    expect(rows().map((r) => r.textContent)).toEqual(['难过·轻', '难过·中', '难过·强']);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索表情' }), { target: { value: 'ANGRY' } });
    expect(rows().map((r) => r.textContent)).toEqual(['生气·中', '生气·强']);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索表情' }), { target: { value: 'zzz' } });
    expect(screen.queryByRole('list', { name: '表情' })).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('未找到包含「zzz」的表情');
  });

  it('draws each face as a cell without the row\'s lead mark', async () => {
    render(<Expressions />);
    const list = await screen.findByRole('list', { name: '表情' });
    expect(list.querySelectorAll('[data-stub="DarkRow"]')).toHaveLength(20);
    expect(list.querySelectorAll('[data-stub="DarkRow"]:not([data-no-lead])')).toHaveLength(0);
    expect(list.querySelector('[data-lead]')).toBeNull();
  });

  it('holds a row\'s pose on the preview and lights it; a second click lets it go', async () => {
    const facial = vi.spyOn(bridge.avatar.preview, 'facial');
    render(<Expressions />);
    await screen.findByRole('list', { name: '表情' });
    await click(row('害羞'));
    expect(facial).toHaveBeenLastCalledWith('data_facialmorph_emotion_shya');
    expect(row('害羞').getAttribute('aria-pressed')).toBe('true');
    await click(row('担心'));
    expect(facial).toHaveBeenLastCalledWith('data_facialmorph_emotion_worrieda');
    expect(row('害羞').getAttribute('aria-pressed')).toBe('false');
    await click(row('担心'));
    expect(facial).toHaveBeenLastCalledWith(null);
    expect(row('担心').getAttribute('aria-pressed')).toBe('false');
  });

  it('names the held face in the foot bar, whose 停止表情 lets it go', async () => {
    const facial = vi.spyOn(bridge.avatar.preview, 'facial');
    render(<Expressions />);
    await screen.findByRole('list', { name: '表情' });
    expect(screen.queryByRole('group', { name: '正在预览的表情' })).toBeNull();
    await click(row('害羞'));
    const bar = screen.getByRole('group', { name: '正在预览的表情' });
    expect(bar.textContent).toContain('害羞正在页内预览');
    await click(within(bar).getByRole('button', { name: '停止表情' }));
    expect(facial).toHaveBeenLastCalledWith(null);
    expect(row('害羞').getAttribute('aria-pressed')).toBe('false');
    expect(screen.queryByRole('group', { name: '正在预览的表情' })).toBeNull();
  });
});

const record = (mode: ServiceRecord['mode']): ServiceRecord => ({ mode, url: 'http://127.0.0.1:48830', ssh_host: '', start_script: '', command: [], cwd: '' });
const motionOn = () => vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts: record('off'), tts_api: record('off'), tts_openai: record('off'), tts_breeze: record('off'), motion: record('url'), mocap: record('off'), llm: record('off') });
const generateKey = () => screen.getByRole('button', { name: /(^|\s)生成$/ });
const pick = vi.fn();
function Try({ character }: { character: string }) {
  const [client] = useState(createQueryClient);
  return (
    <QueryClientProvider client={client}>
      <GenerateTry character={character} toast={toast} stamp={0} selected={null} onSelect={pick} />
    </QueryClientProvider>
  );
}
afterEach(() => pick.mockReset());

describe('生成', () => {
  it('a clip for the character shown is not replaced by one asked for an earlier character', async () => {
    motionOn();
    const answers: Array<(r: { ok: true; id: string; seconds: number }) => void> = [];
    vi.spyOn(bridge.motion, 'tryGenerate').mockImplementation(() => new Promise((r) => answers.push(r)));
    const { rerender } = render(<Try character="si" />);
    fireEvent.change(await screen.findByRole('textbox', { name: '动作描述' }), { target: { value: '挥手' } });
    await click(generateKey());
    rerender(<Try character="voice_a" />);
    await click(generateKey());
    await act(async () => answers[1]!({ ok: true, id: 'gm-b', seconds: 3 }));
    await act(async () => answers[0]!({ ok: true, id: 'gm-a', seconds: 4 }));
    expect(screen.getByRole('group', { name: '生成的动作' }).textContent).toContain('3.0 秒');
    expect(pick.mock.calls).toEqual([[{ id: 'gm-b', seconds: 3, prompt: '挥手' }]]);
  });

  it('a clip that lands after the character changed is neither picked nor played', async () => {
    motionOn();
    let answer: (r: { ok: true; id: string; seconds: number }) => void = () => {};
    vi.spyOn(bridge.motion, 'tryGenerate').mockReturnValue(new Promise((r) => (answer = r)));
    const play = vi.spyOn(bridge.avatar.preview, 'playGenerated');
    const { rerender } = render(<Try character="si" />);
    fireEvent.change(await screen.findByRole('textbox', { name: '动作描述' }), { target: { value: '挥手' } });
    await click(generateKey());
    rerender(<Try character="voice_a" />);
    await act(async () => answer({ ok: true, id: 'gm-a', seconds: 4 }));
    expect(pick).not.toHaveBeenCalled();
    expect(play).not.toHaveBeenCalled();
  });

  it('with 动作生成 off, leads to its switch rather than to the motion model', async () => {
    pluginsReset();
    motionOn();
    render(<Try character="si" />);
    await click(await screen.findByRole('button', { name: /前往开启/ }));
    expect(window.location.hash).toContain('/features?item=plugins.motion_generation');
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('generates a clip from the words, shows its progress, then picks it and plays it once on the preview', async () => {
    motionOn();
    let answer: (r: { ok: true; id: string; seconds: number }) => void = () => {};
    const generate = vi.spyOn(bridge.motion, 'tryGenerate').mockReturnValue(new Promise((r) => (answer = r)));
    const play = vi.spyOn(bridge.avatar.preview, 'playGenerated');
    render(<Try character="si" />);
    const box = await screen.findByRole('textbox', { name: '动作描述' });
    expect(box.getAttribute('maxlength')).toBe('300');
    expect(isDisabled(generateKey())).toBe(true);
    fireEvent.change(box, { target: { value: '  开心地挥手 ' } });
    await click(generateKey());
    expect(generate).toHaveBeenCalledWith('开心地挥手');
    expect(screen.getByRole('progressbar')).toBeTruthy();
    await act(async () => answer({ ok: true, id: 'gm-0123456789abcdef', seconds: 4 }));
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.getByRole('group', { name: '生成的动作' }).textContent).toContain('4.0 秒');
    expect(play.mock.calls).toEqual([['gm-0123456789abcdef']]);
    expect(pick).toHaveBeenLastCalledWith({ id: 'gm-0123456789abcdef', seconds: 4, prompt: '开心地挥手' });
    expect(screen.queryByRole('button', { name: /播放/ })).toBeNull();
    generate.mockResolvedValue({ ok: true, id: 'gm-fedcba9876543210', seconds: 3 });
    await click(screen.getByRole('button', { name: /重新生成/ }));
    await waitFor(() => expect(screen.getByRole('group', { name: '生成的动作' }).textContent).toContain('3.0 秒'));
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('says why a clip was not made, in the pane, and keeps the key for another try', async () => {
    motionOn();
    vi.spyOn(bridge.motion, 'tryGenerate').mockResolvedValue({ ok: false, reason: 'retarget_failed' });
    render(<Try character="si" />);
    fireEvent.change(await screen.findByRole('textbox', { name: '动作描述' }), { target: { value: '转一圈' } });
    await click(generateKey());
    expect(screen.getByRole('alert').textContent).toContain('生成的动作无法适配当前角色的骨骼');
    expect(isDisabled(generateKey())).toBe(false);
  });

  it('shows only 去连接 while the motion model is off, and after the model answers no_service', async () => {
    render(<Try character="si" />);
    const connect = await screen.findByRole('button', { name: /前往连接/ });
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByRole('textbox')).toBeNull();
    await click(connect);
    expect(window.location.hash).toContain('/features?item=svc_motion');
    cleanup();

    motionOn();
    vi.spyOn(bridge.motion, 'tryGenerate').mockResolvedValue({ ok: false, reason: 'no_service' });
    render(<Try character="si" />);
    fireEvent.change(await screen.findByRole('textbox', { name: '动作描述' }), { target: { value: '跳一下' } });
    await click(generateKey());
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /前往连接/ })).toBeTruthy();
  });
});
