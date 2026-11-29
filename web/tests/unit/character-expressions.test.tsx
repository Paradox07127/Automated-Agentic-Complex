// 角色页 动作 →「表情」and「生成」: the expression list's search, play and stop and its 200-row cut; 生成试播's clip, its failure and
// the one 去连接 key without a motion model.
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, ServiceRecord } from '../../src/bridge/protocol';
import { ExpressionList, SHOWN } from '../../src/pages/character/ExpressionList';
import { GenerateTry } from '../../src/pages/character/GenerateTry';

let bridge: AgenticComplexBridge;
const toast = vi.fn();
const click = (el: Element) => act(async () => void fireEvent.click(el));

beforeEach(() => {
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  window.location.hash = '';
  vi.restoreAllMocks();
  toast.mockReset();
});

function Expressions() {
  const [playing, setPlaying] = useState<string | null>(null);
  return <ExpressionList character="si" playing={playing} onPlaying={setPlaying} toast={toast} />;
}

const rows = () => within(screen.getByRole('list', { name: '表情' })).getAllByRole('listitem');
const row = (name: string) => within(screen.getByRole('list', { name: '表情' })).getByRole('button', { name });

describe('表情', () => {
  it('lists her expressions by name and keeps those whose name has the search word', async () => {
    render(<Expressions />);
    await screen.findByRole('list', { name: '表情' });
    expect(rows()).toHaveLength(30);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索表情' }), { target: { value: 'SMILE' } });
    expect(rows().map((r) => r.textContent)).toEqual(['dialog_smile_01', 'dialog_smile_02']);
    fireEvent.change(screen.getByRole('textbox', { name: '搜索表情' }), { target: { value: 'zzz' } });
    expect(screen.queryByRole('list', { name: '表情' })).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('没有名字含「zzz」的表情');
  });

  it('plays a row on the preview and lights it; a second click stops it', async () => {
    const facial = vi.spyOn(bridge.avatar.preview, 'facial');
    render(<Expressions />);
    await screen.findByRole('list', { name: '表情' });
    await click(row('dialog_shy_01'));
    expect(facial).toHaveBeenLastCalledWith('A_facial_si_dialog_shy_01');
    expect(row('dialog_shy_01').getAttribute('aria-pressed')).toBe('true');
    await click(row('dialog_pout_02'));
    expect(facial).toHaveBeenLastCalledWith('A_facial_si_dialog_pout_02');
    expect(row('dialog_shy_01').getAttribute('aria-pressed')).toBe('false');
    await click(row('dialog_pout_02'));
    expect(facial).toHaveBeenLastCalledWith(null);
    expect(row('dialog_pout_02').getAttribute('aria-pressed')).toBe('false');
  });

  it(`draws the first ${SHOWN} rows that match and says how many more there are`, async () => {
    vi.spyOn(bridge.character, 'expressions').mockResolvedValue(
      Array.from({ length: 1328 }, (_, i) => ({ id: `A_facial_${i}`, name: `talk_${String(i).padStart(4, '0')}` })),
    );
    render(<Expressions />);
    await screen.findByRole('list', { name: '表情' });
    expect(rows()).toHaveLength(SHOWN + 1);
    expect(rows().at(-1)!.textContent).toBe('还有 1128 条，输入关键词缩小范围');
    fireEvent.change(screen.getByRole('textbox', { name: '搜索表情' }), { target: { value: 'talk_00' } });
    expect(rows()).toHaveLength(100);
    expect(screen.queryByText(/还有 \d+ 条/)).toBeNull();
  });
});

const record = (mode: ServiceRecord['mode']): ServiceRecord => ({ mode, url: 'http://127.0.0.1:48830', ssh_host: '', start_script: '', command: [], cwd: '' });
const motionOn = () => vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts: record('off'), motion: record('url'), llm: record('off') });
const generateKey = () => screen.getByRole('button', { name: /(^|\s)生成$/ });

describe('生成', () => {
  it('generates a clip from the words, shows its progress, then plays it on the preview', async () => {
    motionOn();
    let answer: (r: { ok: true; id: string; seconds: number }) => void = () => {};
    const generate = vi.spyOn(bridge.motion, 'tryGenerate').mockReturnValue(new Promise((r) => (answer = r)));
    const play = vi.spyOn(bridge.avatar.preview, 'playGenerated');
    render(<GenerateTry character="si" toast={toast} />);
    const box = await screen.findByRole('textbox', { name: '动作描述' });
    expect(box.getAttribute('maxlength')).toBe('300');
    expect((generateKey() as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(box, { target: { value: '  开心地挥手 ' } });
    await click(generateKey());
    expect(generate).toHaveBeenCalledWith('开心地挥手');
    expect(screen.getByRole('progressbar')).toBeTruthy();
    await act(async () => answer({ ok: true, id: 'gm-0123456789abcdef', seconds: 4 }));
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.getByRole('group', { name: '生成的动作' }).textContent).toContain('4.0 秒');
    await click(screen.getByRole('button', { name: /播放/ }));
    expect(play).toHaveBeenCalledWith('gm-0123456789abcdef');
    generate.mockResolvedValue({ ok: true, id: 'gm-fedcba9876543210', seconds: 3 });
    await click(screen.getByRole('button', { name: /再生成/ }));
    await waitFor(() => expect(screen.getByRole('group', { name: '生成的动作' }).textContent).toContain('3.0 秒'));
    expect(generate).toHaveBeenCalledTimes(2);
  });

  it('says why a clip was not made, in the pane, and keeps the key for another try', async () => {
    motionOn();
    vi.spyOn(bridge.motion, 'tryGenerate').mockResolvedValue({ ok: false, reason: 'retarget_failed' });
    render(<GenerateTry character="si" toast={toast} />);
    fireEvent.change(await screen.findByRole('textbox', { name: '动作描述' }), { target: { value: '转一圈' } });
    await click(generateKey());
    expect(screen.getByRole('alert').textContent).toContain('生成的动作套不到这个角色身上');
    expect((generateKey() as HTMLButtonElement).disabled).toBe(false);
  });

  it('shows only 去连接 while the motion model is off, and after the model answers no_service', async () => {
    render(<GenerateTry character="si" toast={toast} />);
    const connect = await screen.findByRole('button', { name: /去连接/ });
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.queryByRole('textbox')).toBeNull();
    await click(connect);
    expect(window.location.hash).toContain('/settings?group=services&item=svc_motion');
    cleanup();

    motionOn();
    vi.spyOn(bridge.motion, 'tryGenerate').mockResolvedValue({ ok: false, reason: 'no_service' });
    render(<GenerateTry character="si" toast={toast} />);
    fireEvent.change(await screen.findByRole('textbox', { name: '动作描述' }), { target: { value: '跳一下' } });
    await click(generateKey());
    expect(screen.getAllByRole('button')).toHaveLength(1);
    expect(screen.getByRole('button', { name: /去连接/ })).toBeTruthy();
  });
});
