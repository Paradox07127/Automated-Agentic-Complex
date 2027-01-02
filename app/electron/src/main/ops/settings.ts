// `settings.*` over config.json, and what a save has the running parts do.
import { lstatSync, mkdirSync, readdirSync, rmSync, truncateSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { GUIDE_SETTINGS } from '../../common/onboarding.ts';
import type { OpAnswer } from '../../common/op-types.ts';
import {
  idsOfKeys, isHotkeyRow, parseChanges, planSave, Rejection, ROWS, rowById, ruleOf, schema,
  type SettingValue, settingValues, snapshot, validateHotkey, valuesById, withSettings,
} from '../../common/settings.ts';
import { configStore } from '../config-store.ts';
import { writeAtomic } from '../files.ts';
import { crashDumps } from '../crash.ts';
import { ERROR_FILES, LOG_SOURCES } from '../../common/log-line.ts';
import { flushErrors, flushLogs } from '../log.ts';
import { sourcePath } from './logs.ts';
import { DEFAULTS_MARK } from '../packaged.ts';
import { inTurn, stopDances } from './avatar.ts';
import { danceOn } from '../dances.ts';
import type { PageOps, OpsContext } from './context.ts';
import { watch } from './events.ts';
import { clearPasted } from './adopt.ts';
import { askForPluginGrants } from './permissions.ts';
import { parseJson } from '../../common/json.ts';
import { asObject, errorText } from '../../../../../protocol/ui-bridge/values.mts';
import { agentdError } from '../../../../../protocol/ui-bridge/shell.mts';

/** The copy of the user's own avatar, a square WebP the page made; served as `user-avatar/`. */
export const avatarDir = (supportDir: string) => join(supportDir, 'user-avatar');
const MAX_AVATAR_BYTES = 1 << 20;

/** Merges `values` into the file. */
export function saveSettings(path: string, values: Record<string, SettingValue>): void {
  configStore.update(path, (doc) => withSettings(doc, values));
}

/** Writers keep logs open. Drain pending lines and repeat counts before emptying their files in place. */
async function wipeLocalFiles(config: OpsContext['config']): Promise<number> {
  const { supportDir } = config;
  clearPasted(supportDir);
  const logsDir = join(supportDir, 'logs');
  for (const path of [logsDir, join(logsDir, 'crashes')]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('linked log directory');
  }
  for (const dump of crashDumps(supportDir, true)) rmSync(dump, { force: true });
  flushErrors();
  await flushLogs();
  const logs: string[] = [];
  for (const source of LOG_SOURCES) {
    const path = sourcePath(config, source);
    const dir = dirname(path);
    if (source.dir === 'agentd' && lstatSync(dirname(dir), { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('linked voice directory');
    if (dir !== logsDir && lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error('linked log directory');
    logs.push(path);
    if (source.dir !== 'agentd') logs.push(path + '.1');
  }
  for (const name of Object.values(ERROR_FILES)) logs.push(join(logsDir, name), join(logsDir, name + '.1'));
  let count = 0;
  for (const path of logs) {
    try {
      const st = lstatSync(path, { throwIfNoEntry: false });
      if (!st) continue;
      if (!st.isFile() || st.nlink > 1) throw new Error('not a private log file');
      truncateSync(path, 0);
      count += 1;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  }
  return count;
}

/** The helper's devices, read without opening one; throws while it does not answer. */
async function audioDevices(ctx: OpsContext, op: 'mic.devices' | 'audio.outputs') {
  const reply = await ctx.helper.request(op, {});
  if (!reply.ok) {
    ctx.log(`helper ${op} failed code=${reply.error.code}`);
    throw new BridgeFailure('unavailable', 'the helper did not answer');
  }
  return reply.result.devices.map((d) => ({ id: d.id, name: d.name, isDefault: d.default }));
}

/** A settings.save that wrote nothing: `error` a code of protocol/errors/errors.json, or `refused` with the sentence the page shows. */
const refusal = (error: string, message?: string): OpAnswer<'settings.save'> => ({ restart: 'none', values: {}, notApplied: [], error, ...(message !== undefined && { message }) });

/** Tells agentd to read config.json's saved `keys` again: those it did not take. */
export async function tellAgentd(ctx: OpsContext, keys: string[]): Promise<string[]> {
  const runs = ctx.supervisor.state().kind === 'running';
  const status = await ctx.agentd.request('POST', '/settings/changed', { ui_language: ctx.uiLanguage() }).then((r) => r.status, () => 0);
  // One that does not run yet reads them once it is ready.
  if (status === 200 || !runs) return [];
  ctx.log(`settings save not taken by agentd status=${status}`);
  // Her words would go on to the engine left.
  if (keys.includes('voice_provider')) ctx.supervisor.restartSoon(['voiceProvider'], true);
  return keys;
}

/** Without `tells` the running agentd does not hear of a save. */
export function settingsOps(ctx: OpsContext, tells = true): PageOps {
  const path = ctx.config.path, platform = ctx.platform;
  // Main keeps this registry when the user reopens the page. A second confirmation joins the same stop and restart.
  let wiping: Promise<void> | undefined;
  const refused = () => ctx.unregisteredHotkeys();
  const load = () => {
    try {
      return settingValues(configStore.readStrict(path));
    } catch {
      throw new BridgeFailure('config_unreadable', basename(path));
    }
  };
  /** The config keys whose effect failed. */
  const run = async (effect: ReturnType<typeof planSave>['effects'][number]): Promise<string[]> => {
    switch (effect.kind) {
      case 'agentdLive': return tells ? tellAgentd(ctx, effect.keys) : [];
      case 'loginItem':
        if (ctx.loginItem.enabled() === null) return [];
        ctx.loginItem.set(effect.on);
        return ctx.loginItem.enabled() === effect.on ? [] : ['launch_at_login'];
      case 'restartAvatar': ctx.supervisor.restartAvatar(); break;
      case 'fps': ctx.saved.fps(); break;
      case 'hotkeys': for (const [key, name] of effect.saved) ctx.saved.hotkey(key, name); break;
      case 'renderLive': ctx.saved.renderLive(effect.keys); break;
      case 'touch': ctx.saved.touch(); break;
      case 'actionSwitch': {
        // With no character on the link, her next list brings it.
        const character = ctx.avatar.currentCharacter;
        if (character) ctx.avatar.saveSwitches(character, { [effect.id]: effect.on }).catch((e: unknown) => ctx.log(`${effect.id} of ${character} not sent: ${errorText(e)}`));
        break;
      }
      case 'appearance': ctx.saved.appearance(); break;
      case 'soundOutput': ctx.saved.soundOutput(); break;
      case 'language': ctx.saved.language();
    }
    return [];
  };
  /** Deletes the copies of the user's own pictures, but for the one named `kept`. */
  const dropAvatars = (kept: string) => {
    const dir = avatarDir(ctx.config.supportDir);
    try {
      for (const name of readdirSync(dir)) if (name !== `${kept}.webp`) rmSync(join(dir, name), { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') ctx.log(`old avatar not deleted: ${errorText(e)}`);
    }
  };
  const saveTurn = inTurn();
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
    const chosen = () => ctx.installs.chosen(Object.keys(plan.values));
    if (Object.keys(plan.write).length === 0) {
      chosen();
      return { restart: 'none', values: valuesById(plan.values), notApplied: [] };
    }
    const danced = danceOn(ctx);
    try {
      configStore.update(path, (doc) => {
        const next = withSettings(doc, plan.write), mark = next[DEFAULTS_MARK];
        if (mark === undefined) return next;
        const unset = ROWS.filter((row) => row.revoke && !Object.hasOwn(plan.write, row.key) && (mark === true || (mark as string[]).includes(row.key))).map((row) => row.key);
        if (unset.length === 0) delete next[DEFAULTS_MARK];
        else if (mark !== true || ROWS.some((row) => row.revoke && Object.hasOwn(plan.write, row.key))) next[DEFAULTS_MARK] = unset;
        return next;
      });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code === 'ENOSPC' ? 'disk_full' : 'write_failed';
      ctx.log(`settings save: ${code} ${errorText(e)}`);
      return refusal(code);
    }
    chosen();
    if (Object.hasOwn(plan.write, 'user_avatar')) dropAvatars(String(plan.write.user_avatar));
    // The save does not wait for the system's prompt.
    const turnedOn = Object.keys(plan.write).filter((k) => k.startsWith('plugins.') && plan.write[k] === true);
    if (turnedOn.length > 0) void askForPluginGrants(ctx, turnedOn.map((k) => k.slice('plugins.'.length)));
    if (danced && plan.write['plugins.dance'] === false) {
      ctx.dances?.stop();
      stopDances(ctx);
    }
    const failed = (await Promise.all(plan.effects.map(run))).flat();
    ctx.settingsChanged(Object.keys(plan.write));
    return { restart: plan.restart, values: valuesById(plan.values), notApplied: idsOfKeys(failed) };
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
    'settings.schema': () => schema(platform, ctx.glassSupported),
    'settings.read': () => snapshot(load(), ctx.loginItem.enabled(),
      ctx.avatar.hello !== null, platform,
      refused(), ctx.glassSupported, ctx.app.updateChannel, ctx.hotkeyRefusalCodes()),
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
      return saveTurn(async () => {
        const r = await write(parsed);
        if (r.restart === 'backend') ctx.supervisor.restartSoon(Object.keys(asked).filter((id) => rowById(id)?.restart === 'backend'), ctx.surface === 'onboarding');
        return r;
      });
    },
    'settings.saveOwnAvatar': ([picture]) => {
      const bytes = Buffer.from(typeof picture === 'string' ? picture : '', 'base64');
      if (bytes.length > MAX_AVATAR_BYTES || bytes.toString('latin1', 0, 4) !== 'RIFF' || bytes.toString('latin1', 8, 12) !== 'WEBP') {
        throw new BridgeFailure('invalid_args', 'picture must be a WebP');
      }
      return saveTurn(async () => {
        const dir = avatarDir(ctx.config.supportDir), name = `own-${Date.now()}`, file = join(dir, `${name}.webp`);
        try {
          mkdirSync(dir, { recursive: true });
          writeAtomic(file, bytes, 0o600);
        } catch (e) {
          ctx.log(`avatar not saved: ${errorText(e)}`);
          return refusal((e as NodeJS.ErrnoException).code === 'ENOSPC' ? 'disk_full' : 'write_failed');
        }
        const saved = await write({ user_avatar: name });
        if (saved.error !== undefined) rmSync(file, { force: true });
        return saved;
      });
    },
    /** protocol.ts `DeletionPreview`: what agentd would delete now if the data kind behind `id` were revoked. */
    'settings.previewDestructive': async ([id]) => {
      const kind = typeof id === 'string' ? rowById(id)?.revoke : undefined;
      if (kind === undefined) throw new BridgeFailure('unknown_setting', String(id));
      const reply = await ctx.agentd.json('POST', '/context/privacy/preview', { revoke: [kind] })
        .catch(() => { throw new BridgeFailure('offline', 'agentd is unreachable'); });
      if (reply.status !== 200) {
        const e = agentdError(reply.status, reply.body);
        throw new BridgeFailure(e.code, e.detail ?? `POST /context/privacy/preview status ${reply.status}`);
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
    /** The config.json name of the next hot key pressed, or null; `null` cancels an active recording. */
    'settings.recordHotkey': async ([id], page) => {
      if (id !== null && (typeof id !== 'string' || !isHotkeyRow(id))) throw new BridgeFailure('unknown_setting', String(id));
      if (!ctx.recordHotkey) throw new BridgeFailure('not_implemented', 'settings.recordHotkey');
      return ctx.recordHotkey(id === null ? null : ruleOf(rowById(id)!), page);
    },
    /** Stops agentd, has its `--reset-local-data` delete, clears the local files and starts agentd again; the settings page's
     *  confirm card is the only ask. */
    'settings.wipeLocalData': async () => {
      const { supervisor } = ctx, state = supervisor.state();
      // Another process holds agentd's port and may be writing to its state dir.
      const busy = () => new BridgeFailure('busy', i18n.t('appMain:settings.wipeBusy'));
      if (state.kind === 'portInUse') throw busy();
      wiping ??= supervisor.whileStopped(async () => {
        const result = await supervisor.resetLocalData(), body = asObject(parseJson(result.last));
        if (body?.error === 'state_in_use') throw busy();
        if (body?.error === 'reset_incomplete') throw new BridgeFailure('failed', i18n.t('appMain:settings.wipeIncomplete'));
        if (body?.error === 'reset_schema_unclassified') throw new BridgeFailure('failed', i18n.t('appMain:settings.wipeUnknownData'));
        if (result.status !== 0 || body === null) {
          const cause = result.stderr.trim().split('\n').at(-1);
          throw new BridgeFailure(typeof body?.error === 'string' ? body.error : 'op_failed',
            `agentd --reset-local-data status ${result.status}${cause ? `: ${cause}` : ''}`);
        }
        try {
          ctx.log(`settings wipe local data: files=${await wipeLocalFiles(ctx.config)}`);
          ctx.reports.clear();
        } catch {
          throw new BridgeFailure('failed', i18n.t('appMain:settings.wipeFilesFailed'));
        }
      }).finally(() => { wiping = undefined; });
      await wiping;
      return null;
    },
    'settings.onChange': watch('settings.onChange', ctx.settingsChanges),
  };
}
