import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import words from '../../../protocol/i18n/zh-Hans/features.json';
import errors from '../../../protocol/errors/errors.json' with { type: 'json' };
import type { FailureTable } from '../../../protocol/errors/errors.generated.ts';
import { createFakeBridge } from '../../src/bridge/fake';
import { FixActions, OPS } from '../../src/features/fix';
import { DEFAULT_PLUGINS, setRunningPlugins } from '../../src/shell/plugins';
import { ToastHost } from '../../src/shell/toast';

afterEach(() => {
  cleanup();
  delete window.agenticComplex;
  setRunningPlugins(DEFAULT_PLUGINS);
  vi.restoreAllMocks();
});

it('every fix of the error table that runs something can run', () => {
  const ops = Object.values((errors as FailureTable).actions).flatMap((a) => (a.kind === 'op' ? [a.target] : []));
  expect(ops.filter((t) => !(t in OPS))).toEqual([]);
});

it('a retest says why it failed, and each running fix shows as running until its own end', async () => {
  const bridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  setRunningPlugins({ ...DEFAULT_PLUGINS, voice: true, light_ai: true });
  const ends: (() => void)[] = [];
  const answers = [{ ok: false, reason: 'no_voice' }, { ok: true, kernel: 'pi', provider: null, model: 'm', elapsed_ms: 5, tokens: null, cost_usd: null, served_context_window: null }];
  vi.spyOn(bridge.agentd, 'request').mockImplementation(() => {
    const body = answers.shift();
    return new Promise((done) => ends.push(() => done({ status: 200, body } as never)));
  });
  render(<><FixActions code="speech_failed" ids={['retest_voice', 'retest_model']} /><ToastHost /></>);
  const [voice, model] = screen.getAllByRole('button');
  fireEvent.click(voice!);
  fireEvent.click(model!);
  await act(async () => ends[1]!());
  expect(voice!.getAttribute('aria-busy')).toBe('true');
  expect(model!.getAttribute('aria-busy')).not.toBe('true');
  await act(async () => ends[0]!());
  expect(document.body.textContent).toContain('当前角色没有声线');
});

it('offers no retest of a feature that is off: agentd refuses it', () => {
  setRunningPlugins({ ...DEFAULT_PLUGINS, voice: false, light_ai: true });
  render(<FixActions code="speech_failed" ids={['retest_voice', 'retest_model']} />);
  expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual([words.fix.actions.retest_model]);
});
