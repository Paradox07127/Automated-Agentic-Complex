// `app.*` and `components.*`.
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { SERVICE_IDS, type ShellPlatform } from '../../../../../protocol/ui-bridge/shell.mts';
import { i18n } from '../../common/i18n.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { diagnosticsText, errorCodeCounts, errorLineCounts, stateCode } from '../../common/diagnostics.ts';
import { ERROR_FILES } from '../../common/log-line.ts';
import { configStore } from '../config-store.ts';
import { supportDirOf } from '../config.ts';
import { crashDumps } from '../crash.ts';
import { logPath } from '../log.ts';
import { saveDevMode } from '../placement/store.ts';
import { buildRecord } from '../platform/index.ts';
import { parseChanges, Rejection, type SettingValue } from '../../common/settings.ts';
import { asObject } from '../../../../../protocol/ui-bridge/values.mts';
import type { PageOps, OpsContext } from './context.ts';
import { watch } from './events.ts';
import { readTail } from './logs.ts';

/** `<devResources>/dev-receipt.json`, read at each call since a deployment replaces it; empty without one. */
function devReceipt(devResources: string | null): { devCommit: string; devDirty: boolean } {
  try {
    if (devResources !== null) {
      const { commit, dirty } = JSON.parse(readFileSync(join(devResources, 'dev-receipt.json'), 'utf8')) as { commit: string; dirty: boolean };
      return { devCommit: commit, devDirty: dirty };
    }
  } catch { /* none deployed */ }
  return { devCommit: '', devDirty: false };
}

/** The packaged app's build (platform/index.ts `buildRecord`); empty without one, as with no packaged app (`contents` null). */
export function bundleBuild(contents: string | null, log: (line: string) => void, platform: ShellPlatform): string {
  if (contents === null) return '';
  const record = buildRecord(contents, log, platform);
  let text = '';
  try {
    text = readFileSync(record.file, 'utf8');
  } catch { /* no build file: empty below */ }
  return record.build(text) ?? '';
}

export function appOps(ctx: OpsContext): PageOps {
  const supportDir = () => {
    if (ctx.config.supportDir === null) throw new BridgeFailure('failed', i18n.t('appMain:shared.noSupportDirConfig'));
    return ctx.config.supportDir;
  };
  const opened = async (path: string) => {
    const error = await ctx.shell.openPath(path);
    if (error !== '') throw new BridgeFailure('failed', error);
  };
  const runtime = ctx.runtime;
  const installs = () => {
    if (!ctx.installs) throw new BridgeFailure('offline', 'agentd is unreachable');
    return ctx.installs;
  };
  const componentId = (id: unknown): string => {
    if (typeof id !== 'string') throw new BridgeFailure('invalid_args', 'id must be a string');
    return id;
  };
  return {
    // Without a coordinator both answer not_implemented.
    ...(runtime && { 'app.runtime': () => runtime.snapshot(), 'app.onRuntime': watch('app.onRuntime', runtime.events) }),
    'app.look': async () => {
      if (!ctx.look) throw new BridgeFailure('offline', i18n.t('appMain:app.lookUnavailable'));
      const r = await ctx.look();
      switch (r.kind) {
        case 'asked': return { line_id: r.lineId, title: r.title };
        case 'refused': throw new BridgeFailure('blocked', r.why);
        case 'rejected': throw new BridgeFailure('failed', `POST /say status ${r.status} ${r.error}`);
        default: throw new BridgeFailure('offline', '');
      }
    },
    'app.lookTarget': async () => {
      if (!ctx.lookTarget) throw new BridgeFailure('offline', i18n.t('appMain:app.lookUnavailable'));
      const target = await ctx.lookTarget();
      if ('why' in target) throw new BridgeFailure('blocked', target.why);
      return target.window;
    },
    'app.info': () => {
      const hook = ctx.library?.hookCommand ?? '';
      return {
        version: ctx.app.version, build: ctx.app.build ?? '', buildGit: ctx.app.buildGit ?? '', os: ctx.app.os,
        cores: availableParallelism(), source: ctx.config.devResources === null ? 'bundle' : 'dev',
        ...devReceipt(ctx.config.devResources),
        hookInstallSteps: hook === '' ? [] : [{ label: i18n.t('appMain:app.hookPreview'), command: `${hook} --dry-run`, terminal: true },
          { label: i18n.t('appMain:app.hookInstall'), command: hook, terminal: true }],
      };
    },
    'app.action': async ([name]) => {
      switch (name) {
        case 'reveal_logs':
          await opened(join(supportDir(), 'logs'));
          return null;
        case 'open_data_folder':
          await opened(supportDir());
          return null;
        case 'open_config':
          await opened(ctx.config.path);
          return null;
        case 'copy_diagnostics': {
          // Also while config.json does not load: the logs its error went to.
          const support = ctx.config.supportDir ?? supportDirOf(ctx.config.path, dirname(ctx.config.path));
          const agentd = stateCode(ctx.supervisor?.state() ?? { kind: 'stopped' });
          const avatar = stateCode(ctx.supervisor?.avatar() ?? { kind: 'stopped' });
          const services = SERVICE_IDS.flatMap((id): [string, string][] => {
            const state = ctx.services?.view(id).state ?? null;
            return state === null ? [] : [[id, stateCode(state)]];
          });
          ctx.clipboard.writeText(diagnosticsText(ctx.app.version, ctx.app.build || '?', ctx.app.os, [['agentd', agentd], ['avatar', avatar], ...services],
            errorCodeCounts(readTail(join(support, 'logs', ERROR_FILES.shell), 256 * 1024)),
            errorLineCounts(readTail(logPath(support, 'companion'), 256 * 1024), readTail(logPath(support, 'agentd'), 256 * 1024)),
            crashDumps(support).map((dump) => basename(dump))));
          return null;
        }
        case 'quit':
          ctx.quit();
          return null;
        case 'check_updates':
          if (!ctx.updater) break;
          void ctx.updater.check(true);
          return null;
        case 'download_update':
          if (!ctx.updater) break;
          await ctx.updater.download();
          return null;
        case 'install_update':
          if (!ctx.updater) break;
          await ctx.updater.install();
          return null;
        case 'adjust_camera':
          if (!ctx.adjustCamera) break;
          if (!ctx.adjustCamera()) throw new BridgeFailure('failed', i18n.t('appMain:app.cameraUnavailable'));
          return null;
        case 'open_onboarding':
          // Every page tour shows again.
          configStore.update(ctx.config.path, (doc) => ('guide_seen' in doc ? { ...doc, guide_seen: [] } : null));
          ctx.openOnboarding();
          return null;
      }
      throw new BridgeFailure('not_implemented', String(name));
    },
    'components.list': () => ctx.components(),
    'components.install': ([id, changes]) => {
      const asked = asObject(changes);
      if (asked === null) throw new BridgeFailure('invalid_args', 'changes must be an object');
      let values: Record<string, SettingValue>;
      try {
        values = parseChanges(asked, ctx.log, ctx.platform);
      } catch (e) {
        if (!(e instanceof Rejection)) throw e;
        throw new BridgeFailure('failed', e.message);
      }
      installs().install(componentId(id), values);
      return null;
    },
    'components.cancel': ([id]) => installs().cancel(componentId(id)),
    'components.remove': ([id]) => installs().remove(componentId(id)),
    'app.setDevMode': ([on]) => {
      if (typeof on !== 'boolean') throw new BridgeFailure('invalid_args', 'on must be a boolean');
      saveDevMode(supportDir(), on);
      return null;
    },
    'app.openQuickInput': () => {
      if (!ctx.openQuickInput) throw new BridgeFailure('failed', i18n.t('appMain:app.quickInputUnavailable'));
      ctx.openQuickInput();
      return null;
    },
  };
}
