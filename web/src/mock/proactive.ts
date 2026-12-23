// Proactive settings and stats (api/settings.py `_proactive_*`): settings PUT takes any non-empty subset of the settings, `quiet_ranges` in minutes of the day.
import type { ProactiveStats } from '../pages/settings/api';
import { ok } from './respond';
import type { MockRoute } from './types';

const DEFAULTS = { companion_mode: false, quiet_enabled: false, quiet_ranges: [[22 * 60, 8 * 60]] };
let settings = DEFAULTS;
const changed = () => ({ rows: settings.quiet_enabled ? ['quiet_hours'] : [] });

const STATS: ProactiveStats = {
  comment: { shown: 5, replied: 2, accepted: 0, feedback: 1 },
  stuck: { shown: 3, replied: 1, accepted: 1, feedback: 1 },
  'signal.check_failed': { shown: 2, replied: 0, accepted: 1, feedback: 0 },
};

export const routes: MockRoute[] = [
  { method: 'GET', path: '/proactive/settings', handler: () => ok(settings) },
  { method: 'PUT', path: '/proactive/settings', handler: ({ body }) => ok((settings = { ...settings, ...(body as Partial<typeof settings>) })) },
  { method: 'GET', path: '/settings/reset', handler: () => ok(changed()) },
  { method: 'POST', path: '/settings/reset', handler: () => ((settings = DEFAULTS), ok(changed())) },
  { method: 'GET', path: '/proactive/stats', handler: () => ok(STATS) },
];
