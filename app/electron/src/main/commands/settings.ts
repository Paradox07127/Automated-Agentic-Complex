import { parseJson } from '../../common/json.ts';
import { PageSession, type StreamEvent } from '../../common/page.ts';
import { idsOfKeys, rowById, type SettingValue } from '../../common/settings.ts';
import { sleep } from '../../common/sleep.ts';
import { RUN_ENDS } from '../control/host.ts';
import type { OpsContext } from '../ops/context.ts';
import { settingsOps, tellAgentd } from '../ops/settings.ts';
import { errorText } from '../../../../../protocol/ui-bridge/values.mts';

/** What can cut her off though agentd takes it without a restart: a plug-in's switch and her voice engine. */
const cutsHer = (key: string) => key === 'voice_provider' || key.startsWith('plugins.') && rowById(key)?.restart === 'none';

/** agentd's `/feed` `settings_save`: config.json values by key that she changed in her turn `run_id`, saved as a settings page
 *  saves them; `POST /shell/receipts` answers. A plug-in switched off, another voice engine and a restart can cut her off: agentd
 *  takes them only when that turn has ended (`run_id` null: the user's undo, no turn) and she is silent. `settings_restart`: agentd
 *  began without config.json, which another program held, and can read it now; `rows` are the switches the restart is shown for. It
 *  comes without any too: every other plug-in and setting waits for it. */
export function settingsCommands(ctx: OpsContext, o: { speaking(): boolean; post(path: string, body: unknown): Promise<unknown>; log(line: string): void }):
(e: StreamEvent) => void {
  // A restart that cannot wait goes through; the others follow() asks for.
  const told: OpsContext = { ...ctx, supervisor: { ...ctx.supervisor, restartSoon: (what, now) => { if (now) ctx.supervisor.restartSoon(what, now); } } };
  const save = settingsOps(told)['settings.save']!;
  /** A save that agentd and the shell follow later. */
  const write = settingsOps({ ...told, settingsChanged: () => {} }, false)['settings.save']!;
  /** The keys agentd then reads again and the saved rows it restarts for. */
  type After = { keys: string[]; rows: string[] };
  const owed = new Map<string, After>();
  const follow = async (after: After) => {
    while (o.speaking()) await sleep(500);
    if (after.keys.length > 0) {
      await tellAgentd(ctx, after.keys);
      ctx.settingsChanged(after.keys);
    }
    if (after.rows.length > 0) ctx.supervisor.restartSoon(after.rows);
  };
  const run = async (c: { request_id: string; run_id: string | null; values: Record<string, SettingValue> }) => {
    const changes = Object.fromEntries(Object.entries(c.values).map(([key, value]) => [idsOfKeys([key])[0] ?? key, value]));
    const keys = Object.keys(c.values), later = c.run_id !== null && keys.some(cutsHer);
    const saved = await Promise.resolve((later ? write : save)([changes], new PageSession(() => {}))).catch((e: unknown) => ({ restart: 'none', error: errorText(e), message: undefined }));
    const rows = saved.restart === 'backend' ? Object.keys(changes).filter((id) => rowById(id)?.restart === 'backend') : [];
    if (c.run_id !== null && saved.error === undefined && (later || rows.length > 0)) {
      const before = owed.get(c.run_id);
      owed.set(c.run_id, { keys: [...before?.keys ?? [], ...(later ? keys : [])], rows: [...before?.rows ?? [], ...rows] });
    }
    const error = saved.message ?? saved.error;
    o.log(`FEED settings_save keys=${keys.join(',')} error=${error ?? 'none'}`);
    await o.post('/shell/receipts', { request_id: c.request_id, ok: error === undefined, ...(error !== undefined && { reason: error }) });
    if (c.run_id === null && rows.length > 0) await follow({ keys: [], rows });
  };
  return (e) => {
    if (e.event === 'settings_save') run(JSON.parse(e.data)).catch((error: unknown) => o.log(`FEED settings_save not answered: ${errorText(error)}`));
    if (e.event === 'settings_restart') {
      const { request_id, rows } = JSON.parse(e.data) as { request_id: string; rows: string[] };
      o.log('FEED settings_restart');
      o.post('/shell/receipts', { request_id, ok: true }).then(() => ctx.supervisor.restartSoon(rows), (error: unknown) => o.log(`FEED settings_restart not answered: ${errorText(error)}`));
    }
    if (e.event !== 'agent_run' || owed.size === 0) return;
    const { run_id: id, phase } = parseJson(e.data) as { run_id: string; phase: string }, after = owed.get(id);
    if (after === undefined || !RUN_ENDS.includes(phase)) return;
    owed.delete(id);
    void follow(after);
  };
}
