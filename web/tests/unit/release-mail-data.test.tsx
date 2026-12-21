import type { ReactNode } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import type { ReleaseMailResponse } from '../../src/bridge/agentd-routes.generated';
import { createQueryClient } from '../../src/data/queryClient';
import { useCodex, useReleaseMail } from '../../src/data/releaseMail';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const release = (version: string, prerelease: boolean): ReleaseMailResponse['releases'][number] =>
  ({ tag: `v${version}`, version, name: version, published_at: '2026-12-20T10:00:00Z', prerelease, url: '', body: '' });
const OLD_TAG = release('0.2.0-pre.20261207', true);
const BETA = release('0.2.0-20261220.42050', true);
const REGULAR = release('0.1.9-20261221.90000', false);

/** The hook on a build of 0.2.0 with these releases saved, the post of read ids held until `posted`. */
async function mount(build: string, updateChannel: 'stable' | 'beta', releases = [BETA, REGULAR, OLD_TAG]) {
  const bridge = getBridge();
  const info = await bridge.app.info();
  const snapshot = await bridge.settings.read();
  vi.spyOn(bridge.app, 'info').mockResolvedValue({ ...info, version: '0.2.0', build });
  vi.spyOn(bridge.settings, 'read').mockResolvedValue({ ...snapshot, saved: { ...snapshot.saved, updateChannel } });
  let posted!: () => void;
  const held = new Promise<void>((r) => (posted = r));
  const request = vi.spyOn(bridge.agentd, 'request').mockImplementation(async (method) => {
    if (method === 'POST') await held;
    return { status: 200, body: (method === 'POST' ? { read: [] } : { releases, read: [], checked_at: null }) as never };
  });
  const client = createQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const hook = renderHook(() => useReleaseMail(), { wrapper });
  await waitFor(() => expect([hook.result.current.mails.length > 0, client.isFetching()]).toEqual([true, 0]));
  return { hook, request, posted };
}
const versions = (mails: ReturnType<typeof useReleaseMail>['mails']) => mails.map((m) => m.version);

it('compares versions number by number: a build packed after every release has no newer mail, an earlier one has', async () => {
  const local = await mount('20261221.143742', 'beta');
  expect(versions(local.hook.result.current.mails)).toEqual([BETA.version, REGULAR.version, OLD_TAG.version]);
  expect(local.hook.result.current.mails.filter((m) => m.newer || m.current)).toEqual([]);
  cleanup();
  const older = await mount('20261220.9000', 'beta');
  expect(versions(older.hook.result.current.mails.filter((m) => m.newer))).toEqual([BETA.version]);
  cleanup();
  const dev = await mount('', 'beta');
  expect(dev.hook.result.current.mails.filter((m) => m.newer || m.current)).toEqual([]);
});

it('shows a stable user no prerelease but the running one', async () => {
  const regular = await mount('20261201.100', 'stable');
  expect(versions(regular.hook.result.current.mails)).toEqual([REGULAR.version]);
  cleanup();
  const running = await mount('20261220.42050', 'stable');
  expect(running.hook.result.current.mails.map((m) => [m.version, m.current])).toEqual([[BETA.version, true], [REGULAR.version, false]]);
});

it('counts a mail read before agentd answers', async () => {
  const { hook, request, posted } = await mount('20261220.42050', 'stable');
  expect(hook.result.current.unread).toBe(2);
  let marked!: Promise<void>;
  act(() => void (marked = hook.result.current.markRead([`release:${BETA.tag}`])));
  await waitFor(() => expect(hook.result.current.unread).toBe(1));
  expect(request).toHaveBeenLastCalledWith('POST', '/release-mail/read', { ids: [`release:${BETA.tag}`] }, undefined);
  posted();
  await act(() => marked);
  expect(hook.result.current.unread).toBe(1);
});

it('shows a notice only on the versions it names', async () => {
  const bridge = getBridge();
  const info = await bridge.app.info();
  vi.spyOn(bridge.app, 'info').mockResolvedValue({ ...info, version: '0.2.0', build: '20261220.42050' });
  const online = (id: string, range: object) => ({ id, tag: 'SYSTEM', date: '2100-01-01', title: id, summary: id, body: id, ...range });
  const notices = [
    online('all', {}), online('later', { min_version: '0.3.0' }), online('later-build', { min_version: '0.2.0-20261221.1' }),
    online('gone', { max_version: '0.1.9' }), online('this', { min_version: '0.2.0', max_version: '0.2.0' }),
  ];
  vi.spyOn(bridge.agentd, 'request').mockResolvedValue({ status: 200, body: { notices } as never });
  const client = createQueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => useCodex(), { wrapper });
  await waitFor(() => expect(result.current.status).toBe('success'));
  expect(result.current.codex.notices.filter((n) => n.date === '2100-01-01').map((n) => n.id)).toEqual(['all', 'this']);
});
