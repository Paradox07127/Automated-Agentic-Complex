import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge } from '../../src/bridge/protocol';
import { createQueryClient } from '../../src/data/queryClient';
import { GenerateTry } from '../../src/pages/character/GenerateTry';
import { pluginsOn, pluginsReset } from './plugins';
import type { ServiceRecord } from '../../../protocol/ui-bridge/shell.mts';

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

const FAILED = '动作生成服务发生错误，请更换描述或稍后重试';

const motionOn = () => {
  const off: ServiceRecord = { mode: 'off', url: '', ssh_host: '', start_script: '', command: [], cwd: '' };
  vi.spyOn(bridge.services, 'read').mockResolvedValue({ tts: off, tts_api: off, tts_openai: off, tts_breeze: off, motion: { ...off, mode: 'url' }, mocap: off, llm: off });
};
function Try() {
  const [client] = useState(createQueryClient);
  return (
    <QueryClientProvider client={client}>
      <GenerateTry character="si" toast={vi.fn()} stamp={0} selected={null} onSelect={() => {}} />
    </QueryClientProvider>
  );
}

const UNKNOWN = '原因未知。请再试一次；反复出现时在「诊断」复制诊断信息';

/** Asks for a motion and returns what the failure row says. */
const said = async () => {
  render(<Try />);
  fireEvent.change(await screen.findByRole('textbox', { name: '动作描述' }), { target: { value: '挥手' } });
  await act(async () => void fireEvent.click(screen.getByRole('button', { name: /(^|\s)生成$/ })));
  return screen.getByRole('alert').textContent ?? '';
};

describe('生成 failure reasons', () => {
  it('a call that throws says the cause is unknown and where to copy the diagnostics, without its message', async () => {
    motionOn();
    vi.spyOn(bridge.motion, 'tryGenerate').mockRejectedValue(new Error('ECONNRESET'));
    const alert = await said();
    expect(alert).toContain(UNKNOWN);
    expect(alert).not.toContain('ECONNRESET');
  });

  it.each([
    ['quality', FAILED],
    ['http_500', FAILED],
    ['internal', UNKNOWN],
    ['http_401', '动作生成服务拒绝了访问，请在「功能 › 动作生成」检查密钥和权限'],
    ['http_404', '填写的地址上没有动作生成服务，请在「功能 › 动作生成」检查地址'],
    ['unsupported_motion_format', '这个动作生成服务的输出格式不受支持，请在「功能 › 动作生成」换用其他服务'],
  ])('%s reads as what the user can do about it', async (reason, words) => {
    motionOn();
    vi.spyOn(bridge.motion, 'tryGenerate').mockResolvedValue({ ok: false, reason });
    expect(await said()).toContain(words);
  });

  it('a timeout says the service did not answer in time and where to test the connection, not that it is busy', async () => {
    motionOn();
    vi.spyOn(bridge.motion, 'tryGenerate').mockResolvedValue({ ok: false, reason: 'timeout' });
    const alert = await said();
    expect(alert).toContain('动作生成服务没有在限定时间内答复');
    expect(alert).toContain('测试连接');
    expect(alert).not.toContain('繁忙');
  });
});
