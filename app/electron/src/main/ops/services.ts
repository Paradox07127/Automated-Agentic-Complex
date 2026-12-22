// `services.*`: config.json's `services` records, and starting and stopping the processes the shell runs for them. A save
// writes the record whole and restarts the service and agentd, whose arguments carry it.
import { existsSync, renameSync } from 'node:fs';
import { i18n } from '../../common/i18n.ts';
import { serviceTokenFile } from '../../common/agentd.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { isServiceId, SERVICE_DEFAULTS, serviceRecord, ServiceRecordError, storedServiceRecord }
  from '../../common/config.ts';
import { isObject } from '../../common/json.ts';
import { GUIDE_SERVICE, GUIDE_SERVICE_MODES } from '../../common/onboarding.ts';
import type { Ops, OpsContext } from './context.ts';
import { configStore } from '../config-store.ts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { SERVICE_IDS, type ServiceId, type ServiceRecord } from '../../../../../protocol/ui-bridge/shell.mts';

const origin = (url: string) => URL.parse(url)?.origin ?? url;
// Under ssh the url is always this machine's: the host behind it is ssh_host.
const endpoint = (r: ServiceRecord) => JSON.stringify([origin(r.url), r.mode === 'ssh' ? r.ssh_host : null, r.mode === 'local']);

export function servicesOps(ctx: OpsContext): Ops {
  const path = ctx.config.path, guide = ctx.surface === 'onboarding';
  /** config.json's `services`, each id it leaves out at its default; one over public http is kept for the user to change. */
  const stored = (raw: Record<string, unknown>): Record<ServiceId, ServiceRecord> => {
    const all = asObject(raw.services) ?? {};
    return Object.fromEntries(SERVICE_IDS.map((id) => [id, Object.hasOwn(all, id) ? storedServiceRecord(id, all[id]) : SERVICE_DEFAULTS[id]])) as
      Record<ServiceId, ServiceRecord>;
  };
  /** config.json's model service record alone: the guide's, which another service's bad record does not hide. */
  const storedGuide = (raw: Record<string, unknown>, warnings?: string[]): ServiceRecord => {
    const all = asObject(raw.services) ?? {};
    return Object.hasOwn(all, GUIDE_SERVICE) ? storedServiceRecord(GUIDE_SERVICE, all[GUIDE_SERVICE], warnings) : SERVICE_DEFAULTS[GUIDE_SERVICE];
  };
  /** The field by which `r` runs something here or on another host, which the guide neither saves nor replaces. */
  const guideRuns = (r: ServiceRecord) => !GUIDE_SERVICE_MODES.has(r.mode) ? 'mode' : r.command.length > 0 ? 'command'
    : (['ssh_host', 'start_script', 'cwd'] as const).find((key) => r[key] !== '');
  /** Throws when the saved model service record is not the guide's to replace, or cannot be read whole. */
  const guideMayReplace = () => {
    let raw: Record<string, unknown>;
    try {
      raw = configStore.readStrict(path);
    } catch {
      return; // save answers config_unreadable
    }
    const warnings: string[] = [];
    let kept: string | undefined;
    try {
      kept = guideRuns(storedGuide(raw, warnings)) ?? (warnings.length > 0 ? 'unread' : undefined);
    } catch (e) {
      if (!(e instanceof ServiceRecordError)) throw e;
      kept = 'unread';
    }
    if (kept !== undefined) throw new BridgeFailure('op_not_allowed', `services.save ${GUIDE_SERVICE} kept ${kept}`);
  };
  const supervised = (id: unknown, act: (id: ServiceId) => Promise<unknown>) => {
    if (!isServiceId(id)) return { ok: false, error: 'unknown_service', line: null };
    if (!ctx.services) return { ok: false, error: 'not_supervised', line: null };
    return act(id);
  };
  let saving: Promise<unknown> = Promise.resolve();
  const save = async (id: ServiceId, record: ServiceRecord): Promise<Record<string, unknown>> => {
    let raw!: Record<string, unknown>, old!: ServiceRecord;
    // Saving over an unreadable file would drop every other key.
    const read = (): boolean => {
      try {
        raw = configStore.readStrict(path);
        old = stored(raw)[id];
        return true;
      } catch {
        return false;
      }
    };
    if (!read()) return { ok: false, error: 'config_unreadable' };
    const ask = record.mode === 'ssh' && record.start_script !== ''
      && (old.mode !== 'ssh' || old.start_script !== record.start_script || old.ssh_host !== record.ssh_host)
      ? i18n.t('appMain:services.confirmSsh', { script: record.start_script, host: record.ssh_host })
      : record.mode === 'local' && (old.mode !== 'local' || JSON.stringify(old.command) !== JSON.stringify(record.command) || old.cwd !== record.cwd)
        ? (record.cwd === '' ? i18n.t('appMain:services.confirmLocal', { command: record.command.join(' ') })
          : i18n.t('appMain:services.confirmLocalIn', { command: record.command.join(' '), cwd: record.cwd }))
        : null;
    if (ask !== null) {
      if (!(await ctx.confirm(ask))) return { ok: false, error: 'declined' };
      // config.json may have changed while the dialog was open.
      if (!read()) return { ok: false, error: 'config_unreadable' };
    }
    // The token installed for the old voice service is not sent to another one: it is set aside before config.json names the
    // new one, and put back when the write fails.
    const ttsTokenCleared = (id === 'tts' || id === 'tts_api' || id === 'tts_openai' || id === 'tts_breeze') && old.mode !== 'off'
      && (record.mode === 'off' || endpoint(old) !== endpoint(record));
    let setAside: string | null = null;
    if (ttsTokenCleared && ctx.config.supportDir !== null) {
      try {
        const token = serviceTokenFile(ctx.config.supportDir, id);
        if (existsSync(token + '.ref')) {
          renameSync(token + '.ref', token + '.revoked');
          setAside = token;
        }
      } catch (e) {
        return { ok: false, error: 'token_not_cleared', message: errorText(e) };
      }
    }
    try {
      configStore.update(path, (doc) => ({ ...doc, services: { ...(isObject(doc.services) ? doc.services : {}), [id]: record } }));
    } catch (e) {
      if (setAside !== null) {
        try {
          renameSync(setAside + '.revoked', setAside + '.ref');
        } catch { /* the old service starts without its token */ }
      }
      if ((e as NodeJS.ErrnoException).code === 'ENOSPC') {
        ctx.log(`services save ${id}: disk_full ${errorText(e)}`);
        return { ok: false, error: 'disk_full', message: errorText(e) };
      }
      return { ok: false, error: 'write_failed', message: errorText(e) };
    }
    ctx.log(`services save ${id} mode=${record.mode}`);
    ctx.services?.saved(id);
    return { ok: true, ...(ttsTokenCleared && { ttsTokenCleared }) };
  };
  return {
    'services.read': () => {
      try {
        if (!guide) return stored(configStore.readStrict(path));
        const { mode, url } = storedGuide(configStore.readStrict(path));
        return { [GUIDE_SERVICE]: { mode, url } };
      } catch (e) {
        if (e instanceof ServiceRecordError) throw new BridgeFailure('invalid_record', e.message);
        throw new BridgeFailure('config_unreadable', 'config.json');
      }
    },
    'services.save': ([id, value]) => {
      if (guide && id !== GUIDE_SERVICE) throw new BridgeFailure('op_not_allowed', `services.save ${String(id)}`);
      if (!isServiceId(id)) return { ok: false, error: 'unknown_service' };
      let record: ServiceRecord;
      try {
        record = serviceRecord(id, value);
      } catch (e) {
        if (!(e instanceof ServiceRecordError)) throw e;
        return { ok: false, error: 'invalid_record', field: e.field, message: e.message };
      }
      const runs = guide ? guideRuns(record) : undefined;
      if (runs !== undefined) throw new BridgeFailure('op_not_allowed', `services.save ${id}.${runs}`);
      // Saved whole: an absent field is written at its default.
      const task = saving.then(() => {
        if (guide) guideMayReplace();
        return save(id, record);
      });
      saving = task.catch(() => {});
      return task;
    },
    'services.start': ([id]) => supervised(id, (s) => ctx.services!.start(s)),
    'services.stop': ([id]) => supervised(id, (s) => ctx.services!.stop(s)),
    'services.restart': ([id]) => supervised(id, (s) => ctx.services!.restart(s)),
  };
}
