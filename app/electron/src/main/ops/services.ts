// `services.*`: config.json's `services` records, and starting and stopping the processes the shell runs for them. A save
// writes the record whole and restarts the service; agentd takes a voice's at once and restarts for another.
import { existsSync, readdirSync, renameSync } from 'node:fs';
import { basename, join } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { fnv1a64, serviceTokenFile } from '../../common/agentd.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { isServiceId, isVoice, SERVICE_DEFAULTS, serviceRecord, ServiceRecordError, storedServiceRecord }
  from '../../common/config.ts';
import { isObject } from '../../common/json.ts';
import type { OpAnswer } from '../../common/op-types.ts';
import { GUIDE_SERVICE, GUIDE_SERVICE_MODES } from '../../common/onboarding.ts';
import type { PageOps, OpsContext } from './context.ts';
import { configStore } from '../config-store.ts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { joinCommand } from '../../../../../protocol/ui-bridge/services.mts';
import { SERVICE_IDS, type ServiceId, type ServiceRecord } from '../../../../../protocol/ui-bridge/shell.mts';

/** What the token of voice service `r` may be sent to. */
const place = (r: ServiceRecord) => r.mode === 'off' ? 'off' : `${r.mode === 'local' ? 'local' : 'url'} ${URL.parse(r.url)?.origin ?? r.url}`;
/** Where the token of the service at `of` waits while config.json is changed to name another one. */
const setAsideFile = (token: string, of: string) => `${token}.for-${fnv1a64(of)}`;

/** config.json's `services` record of `id`; one over public http is kept for the user to change. */
function stored(raw: Record<string, unknown>, id: ServiceId): ServiceRecord {
  const all = asObject(raw.services) ?? {};
  return Object.hasOwn(all, id) ? storedServiceRecord(id, all[id]) : SERVICE_DEFAULTS[id];
}

/** Ends a save that the last run did not: a token set aside goes back when config.json still names its service, else it is
 *  revoked. Before agentd starts. */
export function finishSaves(config: { path: string; supportDir: string }): void {
  const raw = configStore.readStrict(config.path), files = readdirSync(config.supportDir);
  for (const id of SERVICE_IDS.filter(isVoice)) {
    const token = serviceTokenFile(config.supportDir, id), own = setAsideFile(token, place(stored(raw, id)));
    for (const name of files.filter((f) => f.startsWith(`${basename(token)}.for-`))) {
      const back = name === basename(own) && !existsSync(token + '.ref');
      renameSync(join(config.supportDir, name), token + (back ? '.ref' : '.revoked'));
    }
  }
}

export function servicesOps(ctx: OpsContext): PageOps {
  const path = ctx.config.path, guide = ctx.surface === 'onboarding';
  /** The field by which `r` runs something here, which the guide does not save. */
  const guideRuns = (r: ServiceRecord) => !GUIDE_SERVICE_MODES.has(r.mode) ? 'mode' : r.command.length > 0 ? 'command' : r.cwd !== '' ? 'cwd' : undefined;
  const run = (act: 'start' | 'stop' | 'restart'): NonNullable<PageOps['services.start']> => ([id]) => {
    if (!isServiceId(id)) return { ok: false, error: 'unknown_service' };
    return ctx.services[act](id);
  };
  const save = async (id: ServiceId, record: ServiceRecord): Promise<OpAnswer<'services.save'>> => {
    let old!: ServiceRecord;
    // Saving over an unreadable file would drop every other key.
    const read = (): boolean => {
      try {
        old = stored(configStore.readStrict(path), id);
        return true;
      } catch {
        return false;
      }
    };
    if (!read()) return { ok: false, error: 'config_unreadable' };
    const ask = record.mode === 'local' && (old.mode !== 'local' || JSON.stringify(old.command) !== JSON.stringify(record.command) || old.cwd !== record.cwd)
      ? (record.cwd === '' ? i18n.t('appMain:services.confirmLocal', { command: joinCommand(record.command) })
        : i18n.t('appMain:services.confirmLocalIn', { command: joinCommand(record.command), cwd: record.cwd }))
      : null;
    if (ask !== null) {
      if (!(await ctx.confirm(ask))) return { ok: false, error: 'declined' };
      // config.json may have changed while the dialog was open.
      if (!read()) return { ok: false, error: 'config_unreadable' };
    }
    // The token installed for the old voice service is not sent to another one: it is set aside before config.json names the
    // new one, then revoked, or put back when the write fails.
    const moves = isVoice(id) && place(old) !== place(record), ttsTokenCleared = moves && old.mode !== 'off';
    let token = '', setAside: string | null = null;
    if (moves) {
      try {
        token = serviceTokenFile(ctx.config.supportDir, id);
        // One still set aside for the new service was cleared when that was left: `finishSaves` would put it back.
        const cleared = setAsideFile(token, place(record));
        if (existsSync(cleared)) renameSync(cleared, token + '.revoked');
        if (ttsTokenCleared && existsSync(token + '.ref')) {
          const aside = setAsideFile(token, place(old));
          renameSync(token + '.ref', aside);
          setAside = aside;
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
          renameSync(setAside, token + '.ref');
        } catch (failure) {
          ctx.log(`services save ${id}: the old service starts without its token: ${errorText(failure)}`);
        }
      }
      if ((e as NodeJS.ErrnoException).code === 'ENOSPC') {
        ctx.log(`services save ${id}: disk_full ${errorText(e)}`);
        return { ok: false, error: 'disk_full', message: errorText(e) };
      }
      return { ok: false, error: 'write_failed', message: errorText(e) };
    }
    if (setAside !== null) {
      try {
        renameSync(setAside, token + '.revoked');
      } catch (e) {
        ctx.log(`services save ${id}: the old token is revoked at the next start: ${errorText(e)}`);
      }
    }
    ctx.log(`services save ${id} mode=${record.mode}`);
    await ctx.services.saved(id);
    return { ok: true, ...(ttsTokenCleared && { ttsTokenCleared }) };
  };
  return {
    'services.read': () => {
      try {
        const raw = configStore.readStrict(path);
        if (!guide) return Object.fromEntries(SERVICE_IDS.map((id) => [id, stored(raw, id)])) as Record<ServiceId, ServiceRecord>;
        const { mode, url } = stored(raw, GUIDE_SERVICE);
        return { [GUIDE_SERVICE]: { mode, url } } as OpAnswer<'services.read'>;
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
      return save(id, record);
    },
    'services.start': run('start'), 'services.stop': run('stop'), 'services.restart': run('restart'),
  };
}
