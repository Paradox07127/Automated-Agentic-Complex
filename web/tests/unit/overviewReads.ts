// Every overview section read at once, composed the way the page composes them; for tests that check the composed view.
import { overviewOf, readRole, readRunning, readSnapshot, type OverviewSnapshot } from '../../src/pages/overview/load';

const ok = <T>(r: PromiseSettledResult<T>) => (r.status === 'fulfilled' ? r.value : undefined);

/** Rejects as the 待处理 read does when `/agent/snapshot` fails. */
export async function loadOverview(demo: string | null, fail: boolean): Promise<OverviewSnapshot> {
  const snapshot = await readSnapshot(demo, fail);
  const [running, role] = await Promise.allSettled([readRunning({ sessions: true, runs: true }), readRole(demo)]);
  return overviewOf({ snapshot, running: ok(running), role: ok(role) });
}
