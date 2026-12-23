import { parseJson } from '../../common/json.ts';
import { PageSession, type StreamEvent } from '../../common/page.ts';
import { idsOfKeys, rowById, type SettingValue } from '../../common/settings.ts';
import { sleep } from '../../common/sleep.ts';
import { RUN_ENDS } from '../control/host.ts';
import type { OpsContext } from '../ops/context.ts';
import { settingsOps } from '../ops/settings.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

/** agentd's `/feed` `settings_save`: config.json values by key that she changed in her turn `run_id`, saved as a settings page
 *  saves them; `POST /settings/saved` answers. A restart they need waits until that turn has ended and she is silent. */
export function settingsCommands(ctx: OpsContext, o: { speaking(): boolean; post(path: string, body: unknown): Promise<unknown>; log(line: string): void }):
(e: StreamEvent) => void {
  const save = settingsOps({ ...ctx, supervisor: ctx.supervisor && { ...ctx.supervisor, restartSoon: () => {} } })['settings.save']!;
  /** The saved rows by the run whose end restarts agentd for them. */
  const owed = new Map<string, string[]>();
  const run = async (c: { request_id: string; run_id: string | null; values: Record<string, SettingValue> }) => {
    const changes = Object.fromEntries(Object.entries(c.values).map(([key, value]) => [idsOfKeys([key])[0] ?? key, value]));
    const saved = await Promise.resolve(save([changes], new PageSession(() => {}))).catch((e: unknown) => ({ restart: 'none', error: errorText(e), message: undefined }));
    if (saved.restart === 'backend' && c.run_id !== null) owed.set(c.run_id, [...owed.get(c.run_id) ?? [], ...Object.keys(changes).filter((id) => rowById(id)?.restart === 'backend')]);
    const error = saved.message ?? saved.error;
    o.log(`FEED settings_save keys=${Object.keys(c.values).join(',')} error=${error ?? 'none'}`);
    await o.post('/settings/saved', { request_id: c.request_id, ...(error !== undefined && { error }) });
  };
  return (e) => {
    if (e.event === 'settings_save') run(JSON.parse(e.data)).catch((error: unknown) => o.log(`FEED settings_save not answered: ${errorText(error)}`));
    if (e.event !== 'agent_run' || owed.size === 0) return;
    const { run_id: id, phase } = parseJson(e.data) as { run_id: string; phase: string }, rows = owed.get(id);
    if (rows === undefined || !RUN_ENDS.includes(phase)) return;
    owed.delete(id);
    void (async () => {
      while (o.speaking()) await sleep(500);
      ctx.supervisor?.restartSoon(rows);
    })();
  };
}
