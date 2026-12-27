import { useIsFetching, useQueryClient } from '@tanstack/react-query';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { getBridge } from '../../src/bridge';
import type { ReleaseMailResponse } from '../../src/bridge/agentd-routes.generated';
import { useCodex, useReleaseMail } from '../../src/data/releaseMail';
import { WithQuery } from './withQuery';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const release = (version: string, prerelease: boolean): ReleaseMailResponse['releases'][number] =>
  ({ tag: `v${version}`, version, name: version, published_at: '2026-12-20T10:00:00Z', prerelease, url: '', body: '' });
const OLD_TAG = release('0.2.0-pre.20261207', true);
const BETA = release('0.2.0-20261220.42050', true);
const REGULAR = release('0.1.9-20261221.90000', false);

/** The mails of a build of 0.2.0 with these releases saved. */
async function mails(build: string, updateChannel: 'stable' | 'beta') {
  const bridge = getBridge();
  const info = await bridge.app.info();
  const snapshot = await bridge.settings.read();
  vi.spyOn(bridge.app, 'info').mockResolvedValue({ ...info, version: '0.2.0', build });
  vi.spyOn(bridge.settings, 'read').mockResolvedValue({ ...snapshot, saved: { ...snapshot.saved, updateChannel } });
  vi.spyOn(bridge.agentd, 'request').mockResolvedValue({ status: 200, body: { releases: [BETA, REGULAR, OLD_TAG], read: [], checked_at: null } as never });
  const { result } = renderHook(() => ({ mails: useReleaseMail().mails, reading: useIsFetching() }), { wrapper: WithQuery });
  await waitFor(() => expect([result.current.mails.length > 0, result.current.reading]).toEqual([true, 0]));
  const found = result.current.mails;
  cleanup();
  return found;
}
const versions = (of: Awaited<ReturnType<typeof mails>>) => of.map((m) => m.version);

it('a build packed after every release has no newer one, an earlier one has', async () => {
  expect((await mails('20261221.143742', 'beta')).filter((m) => m.newer || m.current)).toEqual([]);
  expect(versions((await mails('20261220.9000', 'beta')).filter((m) => m.newer))).toEqual([BETA.version]);
});

it('a stable user is offered no prerelease but the running one', async () => {
  expect(versions(await mails('20261201.100', 'stable'))).toEqual([REGULAR.version]);
  expect((await mails('20261220.42050', 'stable')).map((m) => [m.version, m.current])).toEqual([[BETA.version, true], [REGULAR.version, false]]);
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
  const { result } = renderHook(() => useCodex(), { wrapper: WithQuery });
  await waitFor(() => expect(result.current.status).toBe('success'));
  expect(result.current.notices.filter((n) => n.date === '2100-01-01').map((n) => n.id)).toEqual(['all', 'this']);
});

it('holds every notice back until the running build is known', async () => {
  const bridge = getBridge();
  const info = await bridge.app.info();
  let known = (_: typeof info) => {};
  vi.spyOn(bridge.app, 'info').mockReturnValue(new Promise((r) => (known = r)));
  const later = { id: 'later', tag: 'SYSTEM', date: '2100-01-01', title: 'later', summary: 'later', body: 'later', min_version: '9.0.0' };
  const request = vi.spyOn(bridge.agentd, 'request').mockResolvedValue({ status: 200, body: { notices: [later] } as never });
  const { result } = renderHook(() => ({ ...useCodex(), reading: useIsFetching({ queryKey: ['release-mail'] }) }), { wrapper: WithQuery });
  await waitFor(() => expect([request.mock.calls.length, result.current.reading]).toEqual([1, 0]));
  expect(result.current.notices).toEqual([]);
  await act(async () => known({ ...info, version: '0.2.0', build: '20261220.42050' }));
  await waitFor(() => expect(result.current.notices.length).toBeGreaterThan(0));
  expect(result.current.notices.map((n) => n.id)).not.toContain('later');
});

it('keeps a mail read through a read that began before agentd took it and ended before its answer', async () => {
  const id = `release:${REGULAR.tag}`;
  let taken = () => {};
  vi.spyOn(getBridge().agentd, 'request').mockImplementation((async (_m: string, path: string) => {
    if (path === '/release-mail/read') await new Promise<void>((r) => (taken = r));
    return { status: 200, body: { releases: [REGULAR], read: path === '/release-mail/read' ? [id] : [], checked_at: null } };
  }) as never);
  const { result } = renderHook(() => ({ ...useReleaseMail(), qc: useQueryClient() }), { wrapper: WithQuery });
  await waitFor(() => expect(result.current.mails).toHaveLength(1));
  await act(async () => {
    const marked = result.current.markRead([id]);
    await result.current.qc.refetchQueries({ queryKey: ['release-mail'] });
    taken();
    await marked;
  });
  await act(() => new Promise((r) => setTimeout(r, 20)));
  expect(result.current.unread).toBe(0);
});

it('shows a mail unread again when its save failed, also when another save goes through meanwhile', async () => {
  const saved: string[] = [];
  const waiting: Array<() => void> = [];
  let hold = false;
  vi.spyOn(getBridge().agentd, 'request').mockImplementation((async (_m: string, path: string, sent?: { ids: string[] }) => {
    if (path === '/release-mail/read' && sent!.ids[0] === 'a') throw { code: 'agentd_down' };
    if (path === '/release-mail/read') saved.push(...sent!.ids);
    else if (hold) await new Promise<void>((r) => waiting.push(r));
    return { status: 200, body: { releases: [REGULAR], read: [...saved], checked_at: null } };
  }) as never);
  const { result } = renderHook(() => useReleaseMail(), { wrapper: WithQuery });
  await waitFor(() => expect(result.current.mails).toHaveLength(1));
  hold = true;
  let failed = Promise.resolve();
  act(() => void (failed = result.current.markRead(['a'])));
  await waitFor(() => expect(waiting).toHaveLength(1));
  hold = false;
  await act(() => result.current.markRead(['b']));
  await act(async () => (waiting.splice(0).forEach((r) => r()), void (await failed)));
  await waitFor(() => expect([...result.current.read]).toEqual(['b']));
});

it('keeps a mail read through an older reply still on its way, and through a first read from before it', async () => {
  const id = `release:${REGULAR.tag}`;
  const body = (read: string[]) => ({ status: 200, body: { releases: [REGULAR], read, checked_at: null, ok: true, offline: false } });
  let saved: string[] = [];
  const waiting: Array<() => void> = [];
  let slow = '/release-mail/sync';
  vi.spyOn(getBridge().agentd, 'request').mockImplementation((async (_m: string, path: string, sent?: { ids: string[] }) => {
    if (path === '/release-mail/read') saved = sent!.ids;
    const reply = body(saved);
    if (path === slow) await new Promise<void>((r) => waiting.push(r));
    return reply;
  }) as never);
  const settle = () => act(() => new Promise((r) => setTimeout(r, 20)));
  const open = () => renderHook(() => useReleaseMail(), { wrapper: WithQuery }).result;
  const loaded = open();
  await waitFor(() => expect(loaded.current.mails).toHaveLength(1));
  const synced = loaded.current.sync(true);
  await act(() => loaded.current.markRead([id]));
  await act(async () => (waiting.splice(0).forEach((r) => r()), void (await synced)));
  await settle();
  expect(loaded.current.unread).toBe(0);
  cleanup();
  saved = [];
  slow = '/release-mail';
  const first = open();
  await waitFor(() => expect(waiting).toHaveLength(1));
  slow = '';
  await act(async () => {
    const marked = first.current.markRead([id]);
    waiting.splice(0).forEach((r) => r());
    await marked;
  });
  await settle();
  expect(first.current.mails).toHaveLength(1);
  expect(first.current.unread).toBe(0);
});
