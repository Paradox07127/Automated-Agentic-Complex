import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { createQueryClient } from '../../src/data/queryClient';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { ExpressionList } from '../../src/pages/character/ExpressionList';
import { GenerateTry } from '../../src/pages/character/GenerateTry';
import { isDisabled } from './dom';
import { pluginsOn, pluginsReset } from './plugins';
import type { ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';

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

const row = (name: string) => within(screen.getByRole('list', { name: '表情' })).getByRole('button', { name });

describe('表情', () => {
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

  it('says she is not on the desktop when the preview is not connected, and the shell\'s own words when it refused', async () => {
    const facial = vi.spyOn(bridge.avatar.preview, 'facial').mockRejectedValueOnce({ code: 'not_connected' }).mockRejectedValueOnce({ code: 'failed', detail: '这套外观没有这个表情' });
    render(<Expressions />);
    await screen.findByRole('list', { name: '表情' });
    await click(row('害羞'));
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('角色还没在桌面上运行，请先启动角色再试'), { severity: 'danger' }));
    await click(row('害羞'));
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith(expect.stringContaining('这套外观没有这个表情'), { severity: 'danger' }));
    expect(facial).toHaveBeenCalledTimes(2);
  });

  it('a refused hold leaves the row unlit and toasts the failure', async () => {
    vi.spyOn(bridge.avatar.preview, 'facial').mockRejectedValue({ code: 'not_implemented' });
    render(<Expressions />);
    await screen.findByRole('list', { name: '表情' });
    await click(row('害羞'));
    expect(row('害羞').getAttribute('aria-pressed')).toBe('false');
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0]![1]).toEqual({ severity: 'danger' });
  });

  it('a refused release keeps the held row lit', async () => {
    const facial = vi.spyOn(bridge.avatar.preview, 'facial');
    render(<Expressions />);
    await screen.findByRole('list', { name: '表情' });
    await click(row('害羞'));
    facial.mockRejectedValue({ code: 'failed' });
    await click(row('害羞'));
    expect(row('害羞').getAttribute('aria-pressed')).toBe('true');
    expect(toast).toHaveBeenCalledTimes(1);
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
});
