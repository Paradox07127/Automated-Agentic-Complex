// The memory run sheet (opened from 记忆管线), capability codes in Chinese, the last unspoken line, old diag links.
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, HttpMethod } from '../../src/bridge/protocol';
import { isoWithOffset } from '../../src/domain/units';
import { NOW } from '../../src/mock/fixtures';
import { DIAG_STATE } from '../../src/mock/diag';
import { NowPanel } from '../../src/pages/diag/NowPanel';
import { issuesOf } from '../../src/pages/diag/status';

let calls: Array<[HttpMethod, string]>;

function install() {
  const fake = createFakeBridge({ surface: 'main', still: true });
  const bridge: AgenticComplexBridge = {
    ...fake,
    agentd: { ...fake.agentd, request: (m, p, b) => (calls.push([m, p]), fake.agentd.request(m, p, b)) },
    diag: { subscribe: () => () => {} },
  };
  window.agenticComplex = bridge;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
  calls = [];
  install();
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.useRealTimers();
});

describe('diag › codes in Chinese', () => {
  it('maps runtime and unknown capability reasons, keeping the code aside', () => {
    const issues = issuesOf({
      plugins: {},
      voice_slow: null,
      at: isoWithOffset(NOW),
      items: {
        personal_agent: { state: 'unavailable', reason: 'native_login_required' },
        generation: { state: 'unavailable', reason: 'character_context_unavailable' },
        voice: { state: 'degraded', reason: 'brand_new_code' },
      },
    });
    for (const i of issues) expect(i.detail).not.toMatch(/[a-z]_[a-z]/);
    expect(issues.find((i) => i.id === 'generation')?.detail).toBe('角色资料未就绪');
    expect(issues.find((i) => i.id === 'voice')).toMatchObject({ detail: '其他原因', code: 'brand_new_code' });
    expect(issues.find((i) => i.id === 'personal_agent')?.detail).toBe('尚未登录内核');
  });

  it('NowPanel shows why and when the last line was not spoken', () => {
    const d = { ...DIAG_STATE, mouth_voice: { ...DIAG_STATE.mouth_voice, speech_failed: { speech_id: 's1', reason: 'unreachable', at: isoWithOffset(NOW - 65_000) } } };
    render(<NowPanel d={d} />);
    expect(screen.getByText('上次输出失败')).toBeTruthy();
    expect(screen.getByText('14:31:05，语音合成失败：无法连接')).toBeTruthy();
  });

  it('NowPanel names the body behavior and the running ones in Chinese', () => {
    const d = { ...DIAG_STATE, body: { ...DIAG_STATE.body, activity: 'relax' }, behavior: { ...DIAG_STATE.behavior, running: [{ behavior_id: 'b', type: 'sit', target: null, since: isoWithOffset(NOW) }] } };
    render(<NowPanel d={d} />);
    const body = screen.getByText(/放松/);
    expect(body.textContent).toContain('执行中：坐姿');
    expect(body.textContent).not.toMatch(/relax|sit/);
    expect(screen.getByText(/当前焦点：编程/)).toBeTruthy();
  });

  it('NowPanel shows her mood code as its Chinese word', () => {
    const d = { ...DIAG_STATE, character_state: { ...DIAG_STATE.character_state, labels: { energy: 'very_sleepy', mood: 'steady', engagement: 'some' } } };
    render(<NowPanel d={d} />);
    const body = screen.getByText(/平稳/);
    expect(body.textContent).not.toMatch(/steady/);
  });
});
