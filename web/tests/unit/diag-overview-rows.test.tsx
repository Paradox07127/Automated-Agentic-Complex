// 诊断 › 总览's rows: a service row's 去设置 and the voice row's reason.
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { Health } from '../../src/domain';
import { rowsOf, type OverviewProps } from '../../src/pages/diag/Overview';
import { processesOf } from '../../src/pages/diag/status';

afterEach(cleanup);

const health = (voice: Health['voice']): Health => ({
  agentd: { up: true, started_at: 0 },
  runtime: { ready: true, name: 'claude', error: null },
  avatar: { child: 'running', fps: null },
  voice,
});

function props(p: Partial<OverviewProps>): OverviewProps {
  return {
    loading: false, health: null, staleAt: null, unreadAt: null, now: 0, procs: null, runtime: null, d: null, issues: [], capsUnread: false, screenOff: false,
    textOnly: false, fps: null, p95: null, over: 0, renderWhy: '', flow: { turns: 0, fails: 0, worst: null, approvals: 0, unread: null },
    source: null, highlight: null, go: () => {}, onTab: () => {}, onRestart: () => {}, onVoiceReset: () => {}, ...p,
  };
}

it("a voice interface service's 前往设置 opens the voice card's service row, as 进程 does", () => {
  const go = vi.fn();
  const procs = processesOf({ agentd: { state: 'running', pid: 1 }, tts_api: { state: 'failed(exited)', pid: null } }, 'connected');
  const row = rowsOf(props({ procs, go })).link.find((r) => r.key === 'tts_api');
  render(<>{row?.actions}</>);
  fireEvent.click(screen.getByRole('button', { name: /前往设置/ }));
  expect(go).toHaveBeenCalledWith({ page: 'settings', group: 'perm', item: 'svc_tts' });
});

it("the voice row says agentd's reason: a plug-in turned off, a base model not downloaded", () => {
  const voice = (v: Health['voice']) => rowsOf(props({ health: health(v) })).link.find((r) => r.key === 'voice');
  const off = voice({ state: 'off', retryAfterS: null, reason: 'plugin_off' });
  expect(off?.why).toBe('语音已关闭');
  expect(off?.stateLabel).toBe('已关闭');
  expect(voice({ state: 'cold', retryAfterS: null, reason: 'base_absent' })?.why).toBe('底模未下载');
});
