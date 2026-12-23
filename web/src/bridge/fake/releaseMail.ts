// The fake bridge's release mail: the running beta, an older beta and a regular release, all read but the running one.
import { isoWithOffset } from '../../domain/units';
import { isoAt } from '../../mock/fixtures';
import { pageAsks } from '../../ui/pageQuery';
import type { MockRoute } from '../../mock/types';
import type { ReleaseMailResponse } from '../agentd-routes.generated';
import { appNow } from '../clock';

export const FAKE_RUNNING = { version: '0.2.0', build: '20261028.41230' };

type Release = ReleaseMailResponse['releases'][number];
const release = (version: string, r: Pick<Release, 'name' | 'published_at' | 'prerelease' | 'body'>): Release => ({
  tag: `v${version}`, version, url: `https://example.invalid/releases/tag/v${version}`, ...r,
});

const RELEASES: readonly Release[] = [
  release(`${FAKE_RUNNING.version}-${FAKE_RUNNING.build}`, {
    name: '0.2.0 beta 2', published_at: '2026-10-28T11:40:00Z', prerelease: true,
    body: '<!-- lang:zh -->\n## 更新内容\n\n- 主页状态标签可以直接打开对应设置。\n- 修复 Breeze 语音开头的爆音。\n\n<!-- lang:en -->\n## What\'s new\n\n- The home status tabs open the setting behind each state.\n- Fixed the click at the start of Breeze speech.\n',
  }),
  release('0.2.0-20261019.38610', {
    name: '0.2.0 beta 1', published_at: '2026-10-19T10:55:00Z', prerelease: true, body: '- 新增 Breeze 语音引擎。\n- 修复若干问题。\n',
  }),
  release('0.1.0-20260930.36000', { name: '0.1.0', published_at: '2026-09-30T10:10:00Z', prerelease: false, body: '首个正式版本。\n' }),
];

export function releaseMailRoutes(): MockRoute[] {
  let read = RELEASES.slice(1).map((r) => `release:${r.tag}`);
  let checkedAt = isoAt(9, 5);
  const state = () => pageAsks('inbox', 'state');
  const view = (): ReleaseMailResponse => ({ releases: state() ? [] : RELEASES.map((r) => ({ ...r })), notices: [], read: [...read], checked_at: checkedAt });
  return [
    { method: 'GET', path: '/release-mail', handler: () => ({ status: 200, body: view() }) },
    { method: 'POST', path: '/release-mail/sync', handler: ({ body }) => {
      if (state() === 'loading') return new Promise<never>(() => {});
      if ((body as { source: string }).source === 'releases') checkedAt = isoWithOffset(appNow());
      return { status: 200, body: { ok: state() !== 'error', offline: state() === 'error', ...view() } };
    } },
    { method: 'POST', path: '/release-mail/read', handler: ({ body }) => {
      const ids = (body as { ids?: string[] } | null)?.ids;
      if (!ids?.length) return { status: 400, body: { error: 'invalid_payload', path: 'ids' } };
      read = [...new Set([...read, ...ids])];
      return { status: 200, body: { read: [...read] } };
    } },
  ];
}
