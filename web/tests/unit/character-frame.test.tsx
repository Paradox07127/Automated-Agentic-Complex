import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { MOTIONS, STATE_WITH_CAUSES } from '../../src/mock/character';
import type { MockRoute } from '../../src/mock/types';
import { Operator, type OperatorProps } from '../../src/pages/character/Operator';
import { pageProps } from './operatorPage';
import { WithQuery } from './withQuery';

const noop = () => {};

/** agentd's GET /characters/:id/binding: `si` speaks with her package voice, `voice_a` has none, others are unknown. */
const BINDING: MockRoute = {
  method: 'GET',
  path: '/characters/:character_id/binding',
  handler: ({ params }) => {
    const id = params.character_id ?? '';
    if (id === 'si') return { status: 200, body: { character_id: id, revision: 0, voice: { voice_id: 'si', language: 'zh', source: 'package' } } };
    if (id === 'voice_a') return { status: 200, body: { character_id: id, revision: 0, voice: null } };
    return { status: 404, body: { error: 'unknown_character' } };
  },
};

const props: OperatorProps = {
  ...pageProps,
  roster: [
    { id: 'si', name: '示例乙', en: 'SI', active: true, voice: true, appearances: [] },
    { id: 'voice_a', name: '示例甲', en: 'VOICE_A', active: false, voice: true, appearances: [] },
  ],
  current: 'si',
  sw: { state: { phase: 'idle' }, request: noop, retry: noop, dismiss: noop },
  offline: false,
  backoff: null,
  onRestart: noop,
  actions: MOTIONS,
  motionsError: null,
  onRetryMotions: noop,
  charState: null,
  toast: noop,
  pane: 'overview',
};

const stageRect = () => document.querySelector('[data-preview-stage]') as HTMLElement;

beforeEach(() => {
  window.agenticComplex = createFakeBridge({ surface: 'main', still: true, routes: [BINDING] });
});
afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  vi.restoreAllMocks();
});

describe('总览', () => {
  it('marks her on the desktop and what she does with 全部角色\'s capsule tag and words', () => {
    render(<Operator {...props} charState={STATE_WITH_CAUSES} />, { wrapper: WithQuery });
    const tags = [...document.querySelector('[data-g="tags"]')!.children];
    expect(tags.map((x) => x.getAttribute('data-stub'))).toEqual(['Pill', 'Pill']);
    expect(tags[0]!.textContent).toBe('在桌面');
  });

  it('says she is not running under the name block, with 重启角色 outside the stage', async () => {
    const restart = vi.fn();
    render(<Operator {...props} offline backoff={8} onRestart={restart} />, { wrapper: WithQuery });
    const status = screen.getByRole('status');
    expect(status.textContent).toContain('角色未运行');
    expect(status.textContent).toContain('将在 8 秒后重试');
    expect(stageRect().contains(status)).toBe(false);
    expect(within(stageRect()).queryAllByRole('button')).toEqual([]);
    fireEvent.click(within(status).getByRole('button', { name: '重启角色画面' }));
    expect(restart).toHaveBeenCalledTimes(1);
  });

  it('says she is hidden, not stopped, and 显示角色 shows her instead of restarting', async () => {
    const bridge = window.agenticComplex!;
    await bridge.avatar.setVisible(false);
    const show = vi.spyOn(bridge.avatar, 'setVisible');
    const restart = vi.fn();
    render(<Operator {...props} offline onRestart={restart} />, { wrapper: WithQuery });
    const status = await screen.findByText('角色已隐藏');
    const row = status.closest('[role="status"]') as HTMLElement;
    expect(row.textContent).not.toContain('角色未运行');
    expect(screen.queryByText('在桌面')).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: '显示角色' }));
    expect(show).toHaveBeenCalledWith(true);
    expect(restart).not.toHaveBeenCalled();
  });

  it('says where a failed switch stopped, with 重试 and 关闭 outside the stage', () => {
    const retry = vi.fn();
    const dismiss = vi.fn();
    const target = props.roster[1]!;
    render(<Operator {...props} sw={{ state: { phase: 'failed', target, stage: 1, reason: '加载资源超时' }, request: noop, retry, dismiss }} />, { wrapper: WithQuery });
    const alert = screen.getByRole('alert');
    expect(alert.textContent).toContain('未能切换至 示例甲');
    expect(alert.textContent).toContain('当前仍为 示例乙');
    expect(alert.textContent).toContain('加载资源超时');
    expect(alert.textContent).toContain('加载资源，中止于此步骤');
    expect(stageRect().contains(alert)).toBe(false);
    fireEvent.click(within(alert).getByRole('button', { name: '重试' }));
    fireEvent.click(within(alert).getByRole('button', { name: '关闭' }));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(dismiss).toHaveBeenCalledTimes(1);
  });
});
