// `settings.*` over config.json. A save runs the effects agentd and the login item take, and on Windows
// restarts the renderer; not the hot keys'. Hot keys the system refused read as none.
import { existsSync, readdirSync, readFileSync, truncateSync, lstatSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { storedSwitches, withSwitches } from '../../common/looks.ts';
import { GUIDE_SETTINGS } from '../../common/onboarding.ts';
import { agentdError } from '../../common/routes.ts';
import {
  allowsRightOption, behaviorSwitches, idsOfKeys, isHotkeyRow, parseChanges, planSave, proxyUrlProblem, Rejection, REVOKE_KINDS, rowById, schema,
  type SettingValue, settingValues, snapshot, validateHotkey, webHotkey, withSettings,
} from '../../common/settings.ts';
import { asObject } from '../../common/json.ts';
import { localScenes } from '../renderer/scenes.ts';
import { studioPrefix, studioScenes } from '../renderer/studio.ts';
import { loadConfig } from '../config.ts';
import { writeAtomic } from '../files.ts';
import { logPath, webLogs } from '../log.ts';
import type { Ops, OpsContext, ToolResult } from './context.ts';
import { watch } from './events.ts';
import { clearPasted } from './adopt.ts';
import { listed } from './holding.ts';
import { askForPluginGrants } from './permissions.ts';

/** config.json's top-level object; throws when the file exists but is not a JSON object. */
export function readObject(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const o: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (typeof o !== 'object' || o === null || Array.isArray(o)) throw new Error(`${basename(path)} is not an object`);
  return o as Record<string, unknown>;
}

/** The values that read as settings. */
function loadSettings(path: string): Record<string, SettingValue> {
  return settingValues(readObject(path));
}

const sortedKeys = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(sortedKeys);
  if (typeof v !== 'object' || v === null) return v;
  return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortedKeys((v as Record<string, unknown>)[k])]));
};

/** config.json's text: keys sorted at every level, two-space indent, no final newline. */
export function configText(object: Record<string, unknown>): string {
  return JSON.stringify(sortedKeys(object), null, 2);
}

/** Writes config.json, owner-only. */
export function writeObject(path: string, object: Record<string, unknown>): void {
  writeAtomic(path, configText(object), 0o600);
}

/** Merges `values` into the file. */
export function saveSettings(path: string, values: Record<string, SettingValue>): void {
  writeObject(path, withSettings(existsSync(path) ? readObject(path) : {}, values));
}

/** Empties the logs and the web log (their writers hold them open); returns how many files. */
function wipeLocalFiles(supportDir: string): number {
  clearPasted(supportDir);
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

export function settingsOps(ctx: OpsContext): Ops {
  const path = ctx.config.path, platform = ctx.platform ?? 'mac';
  const refused = () => ctx.unregisteredHotkeys?.() ?? {};
  const unreadable = () => new BridgeFailure('config_unreadable', basename(path));
  const load = () => {
    try {
      return loadSettings(path);
    } catch {
      throw unreadable();
    }
  };
  /** The local files cleared after agentd's reset, logged with `agentdLine`. */
  const wipeLocal = (agentdLine: string): void => {
    if (ctx.config.supportDir === null) throw new BridgeFailure('failed', i18n.t('appMain:shared.noSupportDir'));
    let files: number;
    try {
      files = wipeLocalFiles(ctx.config.supportDir);
    } catch (e) {
      throw new BridgeFailure('failed', e instanceof Error ? e.message : String(e));
    }
    ctx.log(`settings wipe local data: ${agentdLine} local files=${files}`);
  };
  /** The rows a reset body's `deleted` counts. */
  const rowsOf = (body: Record<string, unknown>): number =>
    Object.values((body.deleted ?? {}) as Record<string, unknown>).filter(Number.isInteger).reduce((a: number, b) => a + (b as number), 0);
  const status = async (method: string, route: string, body: unknown): Promise<number> => {
    try {
      return (await ctx.agentd!.request(method, route, body)).status;
    } catch {
      return 0;
    }
  };
  /** Runs a save's effects; returns the config keys whose effect failed. */
  const apply = async (effects: ReturnType<typeof planSave>['effects']): Promise<string[]> => {
    const failed: string[] = [];
    for (const effect of effects) {
      if (effect.kind !== 'loginItem' && !ctx.agentd) continue;
      if (effect.kind === 'revoke') {
        const s = await status('POST', '/context/privacy/sync', { revoke: [effect.revoke] });
        if (s !== 200) {
          ctx.log(`${effect.revoke} privacy_sync status=${s}`);
          failed.push(effect.key);
        }
      } else if (effect.kind === 'loginItem') {
        if (ctx.loginItem.enabled() === null) continue;
        ctx.loginItem.set(effect.on);
        if (ctx.loginItem.enabled() !== effect.on) failed.push('launch_at_login');
      } else if (effect.kind === 'restartAvatar' || effect.kind === 'fps' || effect.kind === 'hotkeys' || effect.kind === 'renderLive'
        || effect.kind === 'touch' || effect.kind === 'actionSwitch' || effect.kind === 'appearance' || effect.kind === 'weather'
        || effect.kind === 'language') {
        continue;
      } else if (effect.kind === 'agentdLive') {
        const s = await status('POST', '/settings/changed', { ui_language: ctx.uiLanguage?.() ?? 'zh-Hans' });
        if (s !== 200) {
          ctx.log(`settings changed post status=${s}`);
          failed.push(...effect.keys);
        }
      } else if (effect.kind === 'stateAffectsBehavior') {
        const s = await status('PUT', '/character/state/switch', { affects_behavior: effect.on });
        if (s !== 200) {
          ctx.log(`state switch put status=${s}`);
          failed.push('state_affects_behavior');
        }
      } else {
        let raw: Record<string, unknown> = {};
        try {
          raw = readObject(path);
        } catch { /* agentd's defaults */ }
        const s = await status('PUT', '/behavior/switches', behaviorSwitches(raw, ctx.dockOpen?.() ?? false, ctx.reducedMotion?.() ?? false));
        if (s !== 200) {
          ctx.log(`behavior switches put status=${s}`);
          failed.push(...effect.keys);
        }
      }
    }
    return failed;
  };
  /** The current character's table is stored and sent, the other configured characters' only stored
   *  (the link sends a stored table when her list comes); a character without one gets one only to turn it off. */
  const setSwitch = (id: string, on: boolean) => {
    let characters: string[];
    let doc: Record<string, unknown>;
    try {
      characters = loadConfig(path, platform).characters.map((c) => c.id);
      doc = readObject(path);
    } catch (e) {
      ctx.log(`${id} save: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    const current = ctx.avatar?.currentCharacter ?? null;
    let dirty = false;
    let currentSave: { character: string; table: Record<string, boolean> } | null = null;
    for (const character of characters) {
      const stored = storedSwitches(doc, character);
      if (stored === null && on) continue;
      const table = { ...stored, [id]: on };
      if (character === current && ctx.looks) {
        currentSave = { character, table };
      } else {
        doc = withSwitches(doc, character, table);
        dirty = true;
      }
    }
    if (dirty) writeObject(path, doc);
    if (currentSave && ctx.looks) {
      const failed = (why: string) => ctx.log(`${id} save ${currentSave.character} failed: ${why}`);
      ctx.looks.saveSwitches(currentSave.character, currentSave.table).then((r) => { if (r.error !== undefined) failed(r.error); },
        (e: unknown) => failed(e instanceof Error ? e.message : String(e)));
    }
  };
  let saving: Promise<unknown> = Promise.resolve();
  const write = async (changes: Record<string, SettingValue>): Promise<Record<string, unknown>> => {
    let saved: Record<string, SettingValue>;
    try {
      saved = loadSettings(path);
    } catch {
      // Saving over an unreadable file would drop every other key.
      return { restart: 'none', notApplied: [], error: i18n.t('appMain:settings.configUnreadable') };
    }
    // Switching off the provider stops its renderer, including a scene saved on an earlier launch.
    if (changes['plugins.scene_studio'] === false && saved.scene_mode === 'box'
      && typeof saved.scene_id === 'string' && saved.scene_id.startsWith(studioPrefix)) {
      changes = { ...changes, scene_mode: 'off', scene_id: '' };
    }
    // The folder may disappear between opening the list and saving. Check inside the serialized write.
    if (changes.scene_id || changes.scene_mode === 'box') {
      const id = String(changes.scene_id ?? saved.scene_id ?? '');
      if (id.startsWith(studioPrefix)) {
        if ((changes['plugins.scene_studio'] ?? saved['plugins.scene_studio']) !== true
          || !studioScenes(ctx.config.supportDir, ctx.avatar?.currentCharacter, id).length) {
          return { restart: 'none', notApplied: [], error: i18n.t('settingsItems:messages.studioMissing') };
        }
      } else if (!localScenes(ctx.config.supportDir, id, ctx.avatar?.currentCharacter).length) {
        return { restart: 'none', notApplied: [], error: i18n.t('settingsItems:messages.sceneMissing') };
      }
    }
    const plan = planSave(saved, ctx.loginItem.enabled(), changes, platform, refused(), ctx.app.updateChannel);
    if (plan.error !== undefined) return { restart: 'none', notApplied: [], error: plan.error };
    if (Object.keys(plan.write).length === 0) return { restart: 'none', notApplied: [] };
    try {
      saveSettings(path, plan.write);
    } catch (e) {
      return { restart: 'none', notApplied: [], error: i18n.t('appMain:settings.writeFailed', { error: e instanceof Error ? e.message : String(e) }) };
    }
    // The save does not wait for the system's prompt.
    const turnedOn = Object.keys(plan.write).filter((k) => k.startsWith('plugins.') && plan.write[k] === true);
    if (turnedOn.length > 0) void askForPluginGrants(ctx, turnedOn.map((k) => k.slice('plugins.'.length)));
    for (const effect of plan.effects) {
      if (effect.kind === 'restartAvatar') ctx.supervisor?.restartAvatar?.();
      else if (effect.kind === 'fps') ctx.saved?.fps();
      else if (effect.kind === 'hotkeys') for (const [key, name] of effect.saved) ctx.saved?.hotkey(key, name);
      else if (effect.kind === 'renderLive') ctx.saved?.renderLive?.(effect.keys);
      else if (effect.kind === 'touch') ctx.saved?.touch?.();
      else if (effect.kind === 'actionSwitch') setSwitch(effect.id, effect.on);
      else if (effect.kind === 'appearance') ctx.saved?.appearance?.();
      else if (effect.kind === 'weather') ctx.saved?.weather?.();
      else if (effect.kind === 'language') ctx.saved?.language?.();
    }
    const failed = plan.effects.length === 0 ? [] : await apply(plan.effects);
    ctx.settingsChanged?.(Object.keys(plan.write));
    return { restart: plan.restart, notApplied: idsOfKeys(failed) };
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
    'settings.schema': () => {
      const options = localScenes(ctx.config.supportDir, '', ctx.avatar?.currentCharacter).map(({ value, label }) => ({ value, label }));
      if (load()['plugins.scene_studio'] === true) {
        options.push(...studioScenes(ctx.config.supportDir, ctx.avatar?.currentCharacter).map(({ value, label }) => ({ value, label })));
      }
      return schema(platform, ctx.glassSupported ?? true).map((r) => r.id === 'scn.id' ? { ...r, kind: 'select', options } : r);
    },
    'settings.read': () => snapshot(load(), ctx.loginItem.enabled(),
      ctx.avatar ? listed(ctx.avatar).includes('camera_bust') && ctx.avatar.companionCapabilities.includes('camera_bust') : false, platform,
      refused(), ctx.glassSupported ?? true, ctx.app.updateChannel),
    'settings.save': ([changes]) => {
      if (typeof changes !== 'object' || changes === null || Array.isArray(changes)) {
        throw new BridgeFailure('invalid_args', 'changes must be an object');
      }
      const guide = ctx.surface === 'onboarding';
      const other = guide ? Object.keys(changes).find((id) => !GUIDE_SETTINGS.has(id)) : undefined;
      if (other !== undefined) throw new BridgeFailure('op_not_allowed', `settings.save ${other}`);
      let parsed: Record<string, SettingValue>;
      try {
        parsed = parseChanges(changes as Record<string, unknown>, ctx.log, platform);
      } catch (e) {
        return { restart: 'none', notApplied: [], error: e instanceof Rejection ? e.message : String(e) };
      }
      const task = saving.then(() => write(parsed)).then((r) => {
        if (r.restart === 'backend') ctx.supervisor?.restartSoon();
        return r;
      });
      // The page gets this save's failure from `task`; the next save waits for it but not on it.
      saving = task.catch(() => {});
      return task;
    },
    'settings.confirmDestructive': ([id]) => {
      const row = typeof id === 'string' ? rowById(id) : undefined;
      if (!row) return false;
      ctx.log(`settings consent id=${id} key=${row.item.key}`);
      return true;
    },
    /** protocol.ts `DeletionPreview`: what agentd would delete now if the data kind behind `id` were revoked. */
    'settings.previewDestructive': async ([id]) => {
      const kind = typeof id === 'string' ? REVOKE_KINDS[id] : undefined;
      if (kind === undefined) throw new BridgeFailure('unknown_setting', String(id));
      if (!ctx.agentd) throw new BridgeFailure('offline', 'agentd is unreachable');
      let reply: { status: number; body: Record<string, unknown> | null };
      try {
        reply = await ctx.agentd.json('POST', '/context/privacy/sync', { revoke: [kind], dry_run: true });
      } catch {
        throw new BridgeFailure('offline', 'agentd is unreachable');
      }
      const body = reply.body;
      if (reply.status < 200 || reply.status >= 300) {
        const e = agentdError(reply.status, body);
        throw new BridgeFailure(e.code, e.detail ?? `POST /context/privacy/sync status ${reply.status}`);
      }
      const counts = body?.counts;
      if (typeof counts !== 'object' || counts === null || !Object.values(counts).every(Number.isInteger)) {
        throw new BridgeFailure('failed', 'no counts in the dry run');
      }
      return { total: Object.values(counts as Record<string, number>).reduce((a, b) => a + b, 0), counts };
    },
    'settings.validateHotkey': ([id, combo]) => {
      if (typeof id !== 'string' || !isHotkeyRow(id)) throw new BridgeFailure('unknown_setting', String(id));
      const check = validateHotkey(id, combo, load, ctx.loginItem.enabled(), platform, refused());
      if ('error' in check) throw new BridgeFailure('invalid_hotkey', String(combo));
      return check;
    },
    /** protocol.ts `ProxyCheck`: whether a save would take `url` as 代理, and why not. */
    'settings.validateProxy': ([url]) => {
      if (typeof url !== 'string') throw new BridgeFailure('invalid_args', 'url must be a string');
      const reason = proxyUrlProblem(url);
      return reason === null ? { ok: true } : { ok: false, reason };
    },
    /** protocol.ts `MicDevice[]`: the helper's `mic.devices`, which opens no input; none while the helper does not answer. */
    'settings.microphones': async () => {
      if (!ctx.helper) return [];
      const reply = await ctx.helper.request('mic.devices', {});
      if (!reply.ok) {
        ctx.log(`helper mic.devices failed code=${reply.error.code}`);
        return [];
      }
      return (reply.result.devices as { id: string; name: string; default: boolean }[])
        .map((d) => ({ id: d.id, name: d.name, isDefault: d.default }));
    },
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
          let result: ToolResult;
          try {
            result = await reset();
          } catch (e) {
            throw new BridgeFailure('failed', e instanceof Error ? e.message : String(e));
          }
          let body: Record<string, unknown> | null = null;
          try {
            body = asObject(JSON.parse(result.last));
          } catch { /* not its result line */ }
          if (result.status !== 0 || body === null) {
            const cause = result.stderr.trim().split('\n').at(-1);
            throw new BridgeFailure(typeof body?.error === 'string' ? body.error : 'failed',
              `agentd --reset-local-data status ${result.status}${cause ? `: ${cause}` : ''}`);
          }
          const removed = Array.isArray(body.removed_corrupt) ? body.removed_corrupt.join(',') : '';
          wipeLocal(`agentd offline rows=${rowsOf(body)} logs=${Array.isArray(body.logs) ? body.logs.length : 0} removed_corrupt=${removed || 'none'}`);
        });
        return null;
      }
      if (!ctx.agentd) throw new BridgeFailure('failed', 'agentd is unreachable');
      let reply: { status: number; body: Record<string, unknown> | null };
      try {
        reply = await ctx.agentd.json('POST', '/reset', { confirm: 'delete all local data' });
      } catch (e) {
        throw new BridgeFailure('failed', e instanceof Error ? e.message : String(e));
      }
      const body = reply.body;
      if (reply.status < 200 || reply.status >= 300) {
        const e = agentdError(reply.status, body);
        throw new BridgeFailure(e.code, e.detail ?? `POST /reset status ${reply.status}`);
      }
      if (body === null) throw new BridgeFailure('failed', 'POST /reset: not an object');
      wipeLocal(`agentd rows=${rowsOf(body)} logs=${Array.isArray(body.logs) ? body.logs.length : 0}`);
      return null;
    },
    'settings.onChange': watch('settings.onChange', ctx.settingsChanges),
  };
}
