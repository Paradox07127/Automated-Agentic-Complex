import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createFakeBridge } from '../../src/bridge/fake';
import type { AgenticComplexBridge, AgentdResponse } from '../../src/bridge/protocol';
import type { PilotsResponse } from '../../src/bridge/agentd-routes.generated';
import { demoNative } from '../../src/mock/settings';
import { Composer } from '../../src/pages/chat/Composer';
import { PilotRows } from '../../src/pages/settings/groups/Pilots';
import { pluginsOn, pluginsReset } from './plugins';
import { settled } from './settled';
import { SettingsHost } from './settingsHarness';

const bot = (id: string, name: string) => ({ id, name, kind: 'onebot' as const, url: `ws://127.0.0.1/${id}`, model: '', user_id: null, has_key: false });
const ONE = bot('a', 'AstrBot'), TWO = bot('b', 'Hermes');
const of = (...bots: PilotsResponse['bots']): PilotsResponse => ({ driving: null, allowed: [], bots });

let client: QueryClient;
function Client() {
  client = useQueryClient();
  return null;
}

/** The rows with agentd's answers in the test's hands: `reads` counts GET /pilots, which fails where `pilots` gives undefined; `answer` takes each other call. */
async function open({ hidden = false, page = <PilotRows />, answer = () => undefined, pilots = () => of(ONE, TWO) }: {
  hidden?: boolean; page?: ReactNode; answer?: (call: string) => unknown; pilots?: () => unknown;
} = {}) {
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const runtime = await bridge.app.runtime();
  const watchers = new Set<Parameters<typeof bridge.app.onRuntime>[0]>();
  const at = (now: boolean) => ({ ...runtime, visibility: { hidden: now } });
  vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => (watchers.add(cb), cb(at(hidden)), () => watchers.delete(cb)));
  let reads = 0;
  const real = bridge.agentd.request;
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body, headers) => {
    if (method === 'GET' && path === '/pilots') {
      const body = (reads++, await pilots());
      return { status: body === undefined ? 500 : 200, body: body ?? { error: 'internal_error' } } as unknown as AgentdResponse<never>;
    }
    if (path.startsWith('/pilots')) return { status: 200, body: await answer(`${method} ${path}`) } as AgentdResponse<never>;
    return real(method, path, body, headers);
  });
  render(<SettingsHost native={await demoNative()}>{page}<Client /></SettingsHost>);
  await screen.findByText(/AstrBot/);
  return { reads: () => reads, hide: (now: boolean) => act(async () => watchers.forEach((cb) => cb(at(now)))) };
}

beforeEach(() => pluginsOn());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  pluginsReset();
  delete window.agenticComplex;
});

const click = (role: string, name: string | RegExp) => act(async () => void fireEvent.click(screen.getByRole(role, { name })));
const edit = async (name: string) => {
  await click('button', `「${name}」的更多操作`);
  await click('menuitem', '修改');
  return screen.getByRole('dialog');
};
const key = () => screen.getByLabelText<HTMLInputElement>('密钥', { selector: 'input' });
const held = () => {
  let done = (_: PilotsResponse) => {};
  return { answer: new Promise<PilotsResponse>((resolve) => (done = resolve)), done: (now: PilotsResponse) => act(async () => done(now)) };
};

it('a save that ends after its dialog was closed leaves the next one open with what was typed', async () => {
  const save = held();
  await open({ answer: () => save.answer });
  await edit('AstrBot');
  await click('button', '保存');
  await click('button', '取消');
  await edit('Hermes');
  fireEvent.change(key(), { target: { value: 'typed' } });
  await save.done(of({ ...ONE, name: 'Renamed' }, TWO));
  await screen.findByText('Renamed');
  expect(key().value).toBe('typed');
});

it('takes no typing while it saves: nothing typed then would be kept', async () => {
  const save = held();
  await open({ answer: () => save.answer });
  await edit('AstrBot');
  await click('button', '保存');
  await waitFor(() => expect(key().closest('fieldset')?.disabled).toBe(true));
  await save.done(of(ONE, TWO));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});

it('keeps no key in the page once the bot is saved', async () => {
  await open({ answer: () => of(ONE, TWO) });
  await edit('AstrBot');
  fireEvent.change(key(), { target: { value: 'top-secret' } });
  await click('button', '保存');
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(JSON.stringify(client.getMutationCache().getAll().map((m) => m.state.variables))).not.toContain('top-secret'));
});

it('why a bot could not connect goes once the bot is changed', async () => {
  await open({ answer: (call) => (call.endsWith('/drive') ? { accepted: false, reason: 'refused' } : of(ONE, TWO)) });
  const row = () => screen.getByText('AstrBot').closest<HTMLElement>('#bot-a, [id$="bot-a"]')!;
  await act(async () => void fireEvent.click(within(row()).getByRole('button', { name: '让它来' })));
  await screen.findByText('它不接受这个密钥');
  await edit('AstrBot');
  await click('button', '保存');
  await waitFor(() => expect(screen.queryByText('它不接受这个密钥')).toBeNull());
});

it('a read from before a removal does not bring the bot back', async () => {
  const late = held();
  let n = 0;
  await open({ answer: () => of(TWO), pilots: () => (n++ === 0 ? of(ONE, TWO) : late.answer) });
  void client.invalidateQueries({ queryKey: ['pilots'] });
  await click('button', '「AstrBot」的更多操作');
  await click('menuitem', '移除');
  await click('button', '移除');
  await waitFor(() => expect(screen.queryByText('AstrBot')).toBeNull());
  await late.done(of(ONE, TWO));
  await settled();
  expect(screen.queryByText('AstrBot')).toBeNull();
});

it('a double click on 移除 takes the permission of one program, not of the next one too', async () => {
  const calls: string[] = [];
  const allow = (...allowed: string[]) => ({ ...of(ONE), allowed });
  await open({ pilots: () => allow('alpha', 'beta'), answer: (call) => (calls.push(call), allow('beta')) });
  const first = () => screen.getAllByRole('button', { name: '移除' })[0]!;
  await act(async () => void fireEvent.click(first(), { detail: 1 }));
  await waitFor(() => expect(screen.queryByText('alpha')).toBeNull());
  // The next program's row is under the pointer now.
  await act(async () => void fireEvent.click(first(), { detail: 2 }));
  expect(calls).toEqual(['DELETE /pilots/allowed/alpha']);
});

it('accepts a valid 16-digit user number without truncating, and rejects out-of-range numbers', async () => {
  const saved: unknown[] = [];
  const bridge: AgenticComplexBridge = createFakeBridge({ surface: 'main', still: true });
  window.agenticComplex = bridge;
  const runtime = await bridge.app.runtime();
  vi.spyOn(bridge.app, 'onRuntime').mockImplementation((cb) => (cb(runtime), () => {}));
  const real = bridge.agentd.request;
  vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method, path, body, headers) => {
    if (method === 'GET' && path === '/pilots') return { status: 200, body: of(ONE) } as unknown as AgentdResponse<never>;
    if (method === 'POST' && path === '/pilots/bots') return (saved.push(body), { status: 200, body: of(ONE) } as unknown as AgentdResponse<never>);
    return real(method, path, body, headers);
  });
  render(<SettingsHost native={await demoNative()}><PilotRows /></SettingsHost>);
  await screen.findByText(/AstrBot/);
  await edit('AstrBot');
  const userInput = screen.getByLabelText<HTMLInputElement>('你的编号', { selector: 'input' });
  const saveBtn = screen.getByRole<HTMLButtonElement>('button', { name: '保存' });

  fireEvent.change(userInput, { target: { value: '9007199254740992' } });
  expect(userInput.value).toBe('9007199254740992');
  expect(userInput.getAttribute('aria-invalid')).toBe('true');
  expect(saveBtn.disabled || saveBtn.getAttribute('aria-disabled') === 'true').toBe(true);

  fireEvent.change(userInput, { target: { value: '0' } });
  expect(userInput.getAttribute('aria-invalid')).toBe('true');
  expect(saveBtn.disabled || saveBtn.getAttribute('aria-disabled') === 'true').toBe(true);

  fireEvent.change(userInput, { target: { value: '1234567890123456' } });
  expect(userInput.value).toBe('1234567890123456');
  expect(userInput.getAttribute('aria-invalid')).toBeNull();
  await click('button', '保存');
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(saved[0]).toMatchObject({ user_id: 1234567890123456 });
});

it('while she is hidden reads the bots once for editing and lets none of them drive', async () => {
  const { reads, hide } = await open({ hidden: true });
  await act(async () => void fireEvent(window, new Event('visibilitychange')));
  const drive = screen.getAllByRole<HTMLButtonElement>('button', { name: '让它来' });
  expect(drive.map((b) => b.disabled || b.getAttribute('aria-disabled') === 'true')).toEqual([true, true]);
  vi.useFakeTimers();
  await act(async () => void (await vi.advanceTimersByTimeAsync(10_000)));
  expect(reads()).toBe(1);
  vi.useRealTimers();
  await hide(false);
  await waitFor(() => expect(reads()).toBe(2));
  expect(drive.map((b) => b.disabled || b.getAttribute('aria-disabled') === 'true')).toEqual([false, false]);
});

it('a page opened while she is hidden shows the program allowed since the last read', async () => {
  let allowed: string[] = [];
  const Page = () => {
    const [on, setOn] = useState(true);
    return <><button type="button" onClick={() => setOn(!on)}>turn the page</button>{on && <PilotRows />}</>;
  };
  const { hide } = await open({ page: <Page />, pilots: () => ({ ...of(ONE), allowed }) });
  await click('button', 'turn the page');
  allowed = ['my-agent'];
  await hide(true);
  await click('button', 'turn the page');
  await screen.findByText('my-agent');
});

const none = () => {};
const strip = (elsewhere: string | null, pilot = 'AstrBot') => (
  <Composer topicId="t" pilot={pilot} elsewhere={elsewhere} canAttach={false} history={false} busy={false} kernel={null} failed={null} sending={false} onSend={async () => 'sent'} onResend={none} onDiscardFailed={none} onRecheck={none} onStop={null} />
);

it.each([null, '请先切换到她'])('a topic of an Operator who is not on the desktop neither says a program answers there nor moves it (%s)', async (elsewhere) => {
  await open({ pilots: () => ({ ...of(ONE), driving: 'AstrBot' }), page: strip(elsewhere) });
  await settled();
  expect(screen.queryByRole('button', { name: '收回' }) === null).toBe(elsewhere !== null);
  expect(screen.queryByText(/正由 AstrBot 驱动/) === null).toBe(elsewhere !== null);
  const drive = screen.queryByRole<HTMLButtonElement>('button', { name: /让它来/ });
  expect(drive !== null && !drive.disabled && drive.getAttribute('aria-disabled') !== 'true').toBe(false);
});

it('a topic whose program cannot be asked about says so, not that the program has left', async () => {
  const late = held();
  let n = 0;
  await open({ pilots: () => (n++ === 0 ? undefined : late.answer), page: <>{strip(null, 'Hermes')}<i>AstrBot</i></> });
  expect(await screen.findByText(/读取失败/)).toBeTruthy();
  expect(screen.queryByText(/没有接上/)).toBeNull();
  // While it is asked about again, too.
  act(() => void client.invalidateQueries({ queryKey: ['pilots'] }));
  await waitFor(() => expect(n).toBe(2));
  await settled();
  expect(screen.queryByText(/没有接上/)).toBeNull();
});
