// 角色页 动作 →「生成」: each reason agentd or the shell gives for a clip not made reads as what the user can do about it, never
// as its code.
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, ServiceRecord } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { GenerateTry } from '../../src/pages/character/GenerateTry';
import { pluginsOn, pluginsReset } from './plugins';

let bridge: AgenticComplexBridge;

beforeEach(() => {
  pluginsOn('motion_generation');
  bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
});
afterEach(() => {
  pluginsReset();
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

const SETUP = '动作生成服务没有设置好或连不上，去「设置 › 服务 › 动作生成服务」检查';
const BUSY = '动作生成服务正在启动或正忙，稍后再试';
const FAILED = '动作生成服务出错了，换个描述或稍后再试';
const RETARGET = '生成的动作套不到这个角色身上';

const READS: Array<[string, string]> = [
  ['unreachable', SETUP],
  ['busy', BUSY],
  ['generate_failed', FAILED],
  ['a_reason_not_known_yet', FAILED],
  ['retarget_failed', RETARGET],
  ['offline', '后台服务未运行'],
  ['invalid', '动作生成服务不接受这段描述，换个说法再试'],
];

const motionOn = () => {
  const off: ServiceRecord = { mode: 'off', url: '', ssh_host: '', start_script: '', command: [], cwd: '' };
  vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts: off, tts_api: off, tts_openai: off, motion: { ...off, mode: 'url' }, mocap: off, llm: off });
};
function Try() {
  const [client] = useState(createQueryClient);
  return (
    <QueryClientProvider client={client}>
      <GenerateTry character="si" toast={vi.fn()} stamp={0} selected={null} onSelect={() => {}} />
    </QueryClientProvider>
  );
}

describe('生成 failure reasons', () => {
  it.each(READS)('%s reads as what to do, without the code', async (reason, text) => {
    motionOn();
    vi.spyOn(bridge.motion, 'tryGenerate').mockResolvedValue({ ok: false, reason });
    render(<Try />);
    fireEvent.change(await screen.findByRole('textbox', { name: '动作描述' }), { target: { value: '挥手' } });
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: /(^|\s)生成$/ })));
    const alert = screen.getByRole('alert').textContent ?? '';
    expect(alert).toContain(text);
    expect(alert).not.toContain(reason);
  });

  it('a call that throws reads as the generic failure, without its message', async () => {
    motionOn();
    vi.spyOn(bridge.motion, 'tryGenerate').mockRejectedValue(new Error('ECONNRESET'));
    render(<Try />);
    fireEvent.change(await screen.findByRole('textbox', { name: '动作描述' }), { target: { value: '挥手' } });
    await act(async () => void fireEvent.click(screen.getByRole('button', { name: /(^|\s)生成$/ })));
    const alert = screen.getByRole('alert').textContent ?? '';
    expect(alert).toContain(FAILED);
    expect(alert).not.toContain('ECONNRESET');
  });
});
