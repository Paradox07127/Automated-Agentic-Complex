// `settings.*` over config.json, and what a save has the running parts do.
import { existsSync, readdirSync, rmSync, truncateSync, lstatSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { storedSwitches, withSwitches } from '../../common/looks.ts';
import { GUIDE_SETTINGS } from '../../common/onboarding.ts';
import type { OpAnswer } from '../../common/op-types.ts';
import {
  allowsRightOption, behaviorSwitches, idsOfKeys, isHotkeyRow, parseChanges, planSave, Rejection, ROWS, rowById, schema,
  type SettingValue, settingValues, snapshot, validateHotkey, valuesById, webHotkey, withSettings,
} from '../../common/settings.ts';
import { loadConfig } from '../config.ts';
import { configStore } from '../config-store.ts';
import { crashDumps } from '../crash.ts';
import { logPath, webLogs } from '../log.ts';
import { DEFAULTS_MARK } from '../packaged.ts';
import { stopDances } from './avatar.ts';
import { danceOn } from './character.ts';
import type { PageOps, OpsContext } from './context.ts';
import { watch } from './events.ts';
import { clearPasted } from './adopt.ts';
import { listed } from './holding.ts';
import { askForPluginGrants } from './permissions.ts';
import { parseJson } from '../../common/json.ts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { agentdError } from '../../../../../protocol/ui-bridge/shell.mts';

/** Merges `values` into the file. */
export function saveSettings(path: string, values: Record<string, SettingValue>): void {
  configStore.update(path, (doc) => withSettings(doc, values));
}

/** Empties the logs and the web log (their writers hold them open); returns how many files. */
function wipeLocalFiles(supportDir: string): number {
  clearPasted(supportDir);
  for (const dump of crashDumps(supportDir)) rmSync(dump, { force: true });
  let count = 0;
  const logs = join(supportDir, 'logs'), ui = logPath(supportDir, 'ui');
  const logFiles = [
    ...(existsSync(logs) ? readdirSync(logs).map((name) => join(logs, name)) : []),
    ...(resolve(webLogs(supportDir)) === resolve(logs) ? [] : [ui, `${ui}.1`].filter((p) => existsSync(p))),
  ];
  for (const file of logFiles) {
    try {
      if (!lstatSync(file).isFile()) continue;
      truncateSync(file, 0);
      count += 1;
    } catch { /* gone meanwhile */ }
  }
  return count;
}

/** The helper's devices, read without opening one; throws while it does not answer. */
async function audioDevices(ctx: OpsContext, op: 'mic.devices' | 'audio.outputs') {
  const reply = await ctx.helper?.request(op, {});
  if (!reply?.ok) {
    if (reply) ctx.log(`helper ${op} failed code=${reply.error.code}`);
    throw new BridgeFailure('unavailable', 'the helper did not answer');
  }
  return reply.result.devices.map((d) => ({ id: d.id, name: d.name, isDefault: d.default }));
}

/** A settings.save that wrote nothing: `error` a code of protocol/errors/errors.json, or `refused` with the sentence the page shows. */
const refusal = (error: string, message?: string): OpAnswer<'settings.save'> => ({ restart: 'none', values: {}, notApplied: [], error, ...(message !== undefined && { message }) });

export function settingsOps(ctx: OpsContext): PageOps {
  const path = ctx.config.path, platform = ctx.platform;
  const refused = () => ctx.unregisteredHotkeys?.() ?? {};
  const load = () => {
    try {
      return settingValues(configStore.readStrict(path));
    } catch {
      throw new BridgeFailure('config_unreadable', basename(path));
    }
  };
  /** The local files, once agentd's own are gone. */
  const wipeLocal = () => ctx.log(`settings wipe local data: files=${wipeLocalFiles(ctx.config.supportDir!)}`);
  /** The config keys whose effect failed. */
  const run = async (effect: ReturnType<typeof planSave>['effects'][number]): Promise<string[]> => {
    /** `keys` unless the running agentd took the change; one that does not run reads them at its start. */
    const tell = async (keys: string[], method: string, route: string, body: object): Promise<string[]> => {
      if (!ctx.agentd) return [];
      const status = await ctx.agentd.request(method, route, body).then((r) => r.status, () => 0);
      if (status === 200) return [];
      ctx.log(`settings save ${method} ${route} status=${status}`);
      return keys;
    };
    switch (effect.kind) {
      case 'revoke': return tell([effect.key], 'POST', '/context/privacy/sync', { revoke: [effect.revoke] });
      case 'agentdLive': return tell(effect.keys, 'POST', '/settings/changed', { ui_language: ctx.uiLanguage?.() ?? 'zh-Hans' });
      case 'stateAffectsBehavior': return tell(['state_affects_behavior'], 'PUT', '/character/state/switch', { affects_behavior: effect.on });
      case 'behaviorSwitches': return tell(effect.keys, 'PUT', '/behavior/switches',
        behaviorSwitches(configStore.readStrict(path), platform, ctx.dockOpen?.() ?? false, ctx.reducedMotion?.() ?? false));
      case 'loginItem':
        if (ctx.loginItem.enabled() === null) return [];
        ctx.loginItem.set(effect.on);
        return ctx.loginItem.enabled() === effect.on ? [] : ['launch_at_login'];
      case 'restartAvatar': ctx.supervisor?.restartAvatar?.(); break;
      case 'fps': ctx.saved?.fps(); break;
      case 'hotkeys': for (const [key, name] of effect.saved) ctx.saved?.hotkey(key, name); break;
      case 'renderLive': ctx.saved?.renderLive?.(effect.keys); break;
      case 'touch': ctx.saved?.touch?.(); break;
      case 'actionSwitch': setSwitch(effect.id, effect.on); break;
      case 'appearance': ctx.saved?.appearance?.(); break;
      case 'weather': ctx.saved?.weather?.(); break;
      case 'soundOutput': ctx.saved?.soundOutput?.(); break;
      case 'language': ctx.saved?.language?.();
    }
    return [];
  };
  /** The current character's table is stored and sent, the other configured characters' only stored
   *  (the link sends a stored table when her list comes); a character without one gets one only to turn it off. */
  const setSwitch = (id: string, on: boolean) => {
    let characters: string[];
    try {
      characters = loadConfig(path, platform, ctx.config.paths).characters.map((c) => c.id);
    } catch (e) {
      ctx.log(`${id} save: ${errorText(e)}`);
      return;
    }
    const doc = configStore.readStrict(path), current = ctx.looks ? ctx.avatar?.currentCharacter ?? null : null;
    const kept = characters.filter((c) => !on || storedSwitches(doc, c) !== null), others = kept.filter((c) => c !== current);
    if (others.length > 0) {
      configStore.update(path, (fresh) => others.reduce((d, c) => withSwitches(d, c, { ...storedSwitches(d, c), [id]: on }), fresh));
    }
    if (current !== null && kept.includes(current)) {
      const failed = (why: string) => ctx.log(`${id} save ${current} failed: ${why}`);
      ctx.looks!.saveSwitches(current, { ...storedSwitches(doc, current), [id]: on }).then((r) => { if (r.error !== undefined) failed(r.error); },
        (e: unknown) => failed(errorText(e)));
    }
  };
  let saving: Promise<unknown> = Promise.resolve();
  const write = async (changes: Record<string, SettingValue>): Promise<OpAnswer<'settings.save'>> => {
    let saved: Record<string, SettingValue>;
    try {
      saved = load();
    } catch {
      // Saving over an unreadable file would drop every other key.
      return refusal('config_unreadable');
    }
    const plan = planSave(saved, ctx.loginItem.enabled(), changes, platform, refused(), ctx.app.updateChannel);
    if (plan.error !== undefined) return refusal('refused', plan.error);
    const chosen = () => ctx.installs?.chosen(Object.keys(plan.values));
    if (Object.keys(plan.write).length === 0) {
      chosen();
      return { restart: 'none', values: valuesById(plan.values, platform), notApplied: [] };
    }
    const danced = danceOn(ctx);
    // Her own choice of a sharing switch makes the switches hers: agentd's next start takes them as the user's.
    const hers = ROWS.some((row) => row.revoke && Object.hasOwn(plan.write, row.key));
    try {
      configStore.update(path, (doc) => {
        const next = withSettings(doc, plan.write);
        if (hers) delete next[DEFAULTS_MARK];
        return next;
      });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code === 'ENOSPC' ? 'disk_full' : 'write_failed';
      ctx.log(`settings save: ${code} ${errorText(e)}`);
      return refusal(code);
    }
    chosen();
    // The save does not wait for the system's prompt.
    const turnedOn = Object.keys(plan.write).filter((k) => k.startsWith('plugins.') && plan.write[k] === true);
    if (turnedOn.length > 0) void askForPluginGrants(ctx, turnedOn.map((k) => k.slice('plugins.'.length)));
    if (danced && plan.write['plugins.dance'] === false) stopDances(ctx);
    const failed = (await Promise.all(plan.effects.map(run))).flat();
    ctx.settingsChanged?.(Object.keys(plan.write));
    return { restart: plan.restart, values: valuesById(plan.values, platform), notApplied: idsOfKeys(failed) };
  };
  return {
    'settings.desktopShortcut': ([on]) => {
      if (on !== undefined && typeof on !== 'boolean') throw new BridgeFailure('invalid_args', 'Expected a shortcut preference');
      if (!ctx.desktopShortcut) return null;
      try {
        return ctx.desktopShortcut(on);
      } catch (error) {
        ctx.log(`desktop shortcut: ${String(error)}`);
        throw new BridgeFailure('failed', i18n.t('appMain:settings.shortcutFailed'));
      }
    },
    'settings.schema': () => schema(platform, ctx.glassSupported ?? true),
    'settings.read': () => snapshot(load(), ctx.loginItem.enabled(),
      ctx.avatar ? listed(ctx.avatar).includes('camera_bust') : false, platform,
      refused(), ctx.glassSupported ?? true, ctx.app.updateChannel, ctx.hotkeyRefusalCodes?.() ?? {}),
    'settings.save': ([changes]) => {
      const asked = asObject(changes);
      if (asked === null) throw new BridgeFailure('invalid_args', 'changes must be an object');
      const other = ctx.surface === 'onboarding' ? Object.keys(asked).find((id) => !GUIDE_SETTINGS.has(id)) : undefined;
      if (other !== undefined) throw new BridgeFailure('op_not_allowed', `settings.save ${other}`);
      let parsed: Record<string, SettingValue>;
      try {
        parsed = parseChanges(asked, platform);
      } catch (e) {
        if (!(e instanceof Rejection)) throw e;
        return refusal('refused', e.message);
      }
      const task = saving.then(() => write(parsed)).then((r) => {
        if (r.restart === 'backend') ctx.supervisor?.restartSoon(Object.keys(asked).filter((id) => rowById(id)?.restart === 'backend'), ctx.surface === 'onboarding');
        return r;
      });
      // The page gets this save's failure from `task`; the next save waits for it but not on it.
      saving = task.catch(() => {});
      return task;
    },
    /** protocol.ts `DeletionPreview`: what agentd would delete now if the data kind behind `id` were revoked. */
    'settings.previewDestructive': async ([id]) => {
      const kind = typeof id === 'string' ? rowById(id)?.revoke : undefined;
      if (kind === undefined) throw new BridgeFailure('unknown_setting', String(id));
      if (!ctx.agentd) throw new BridgeFailure('offline', 'agentd is unreachable');
      const reply = await ctx.agentd.json('POST', '/context/privacy/sync', { revoke: [kind], dry_run: true })
        .catch(() => { throw new BridgeFailure('offline', 'agentd is unreachable'); });
      if (reply.status !== 200) {
        const e = agentdError(reply.status, reply.body);
        throw new BridgeFailure(e.code, e.detail ?? `POST /context/privacy/sync status ${reply.status}`);
      }
      const counts = reply.body!.counts as Record<string, number>;
      return { total: Object.values(counts).reduce((a, b) => a + b, 0), counts };
    },
    'settings.validateHotkey': ([id, combo]) => {
      if (typeof id !== 'string' || !isHotkeyRow(id)) throw new BridgeFailure('unknown_setting', String(id));
      const check = validateHotkey(id, combo, load, ctx.loginItem.enabled(), platform, refused());
      if ('error' in check) throw new BridgeFailure('invalid_hotkey', String(combo));
      return check;
    },
    'settings.microphones': () => audioDevices(ctx, 'mic.devices'),
    'settings.speakers': () => audioDevices(ctx, 'audio.outputs'),
    /** The page's key caps of the next hot key pressed, or null; not saved. */
    'settings.recordHotkey': async ([id], page) => {
      if (typeof id !== 'string' || !isHotkeyRow(id)) throw new BridgeFailure('unknown_setting', String(id));
      if (!ctx.recordHotkey) throw new BridgeFailure('not_implemented', 'settings.recordHotkey');
      const name = await ctx.recordHotkey(allowsRightOption(rowById(id)!), page);
      return name === null ? null : webHotkey(name, platform);
    },
    /** agentd's `POST /reset`, then, only when it succeeded, the local files; the settings page's confirm card is the only ask.
     *  While agentd does not run, its `--reset-local-data` in place of /reset, with agentd held stopped until the local files
     *  are cleared. */
    'settings.wipeLocalData': async () => {
      const supervisor = ctx.supervisor, kind = supervisor?.state().kind;
      // portInUse: another process holds agentd's port and may be using its state dir; only that one's /reset may clear it.
      if (supervisor?.whileStopped && supervisor.resetLocalData && kind !== 'running' && kind !== 'portInUse') {
        const reset = supervisor.resetLocalData;
        await supervisor.whileStopped(async () => {
          const result = await reset(), body = asObject(parseJson(result.last));
          if (result.status !== 0 || body === null) {
            const cause = result.stderr.trim().split('\n').at(-1);
            throw new BridgeFailure(typeof body?.error === 'string' ? body.error : 'op_failed',
              `agentd --reset-local-data status ${result.status}${cause ? `: ${cause}` : ''}`);
          }
          wipeLocal();
        });
        return null;
      }
      if (!ctx.agentd) throw new BridgeFailure('offline', 'agentd is unreachable');
      const reply = await ctx.agentd.json('POST', '/reset', { confirm: 'delete all local data' });
      if (reply.status !== 200) {
        const e = agentdError(reply.status, reply.body);
        throw new BridgeFailure(e.code, e.detail ?? `POST /reset status ${reply.status}`);
      }
      wipeLocal();
      return null;
    },
    'settings.onChange': watch('settings.onChange', ctx.settingsChanges),
  };
}
