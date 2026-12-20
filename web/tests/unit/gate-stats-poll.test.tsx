// 诊断's proactive stats: read only while 开发者模式 and 「AI 对话」 are on and the page is visible.
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import { WIRE_DIAG_GATE } from '../../src/mock/fixtures';
import { GatePanel } from '../../src/pages/diag/GatePanel';
import { setDevMode } from '../../src/shell/devMode';
import { pluginKey, setPlugins } from '../../src/shell/plugins';
import { pluginsReset } from './plugins';

const statsReads = (request: { mock: { calls: unknown[][] } }) => request.mock.calls.filter(([, p]) => String(p).startsWith('/proactive/stats')).length;

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('GatePanel stats polling', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    window.agenticComplex = createFakeBridge({ surface: 'main', still: true });
    setDevMode(true);
  });
  afterEach(() => {
    cleanup();
    setDevMode(false);
    pluginsReset();
    setHidden(false);
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete window.agenticComplex;
  });

  const mount = () => {
    const request = vi.spyOn(window.agenticComplex!.agentd, 'request').mockResolvedValue({ status: 200, body: {} } as never);
    render(<GatePanel waiting={[]} gate={WIRE_DIAG_GATE} />);
    return request;
  };

  it('reads nothing while 「AI 对话」 is off', async () => {
    setPlugins({ [pluginKey('light_ai')]: false });
    const request = mount();
    await act(async () => void vi.advanceTimersByTime(120_000));
    expect(statsReads(request)).toBe(0);
  });

  it('reads nothing while the page is hidden, and reads again once it shows', async () => {
    setHidden(true);
    const request = mount();
    await act(async () => void vi.advanceTimersByTime(120_000));
    expect(statsReads(request)).toBe(0);
    await act(async () => setHidden(false));
    expect(statsReads(request)).toBe(1);
    await act(async () => setHidden(true));
    await act(async () => void vi.advanceTimersByTime(120_000));
    expect(statsReads(request)).toBe(1);
  });
});
