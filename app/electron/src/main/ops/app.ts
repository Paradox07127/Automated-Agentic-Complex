// `app.info`, `app.action`, `app.look`, `app.openQuickInput`, `app.runtime` and `app.onRuntime`.
import { closeSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';
import { dirname, join } from 'node:path';
import { stateText } from '../../common/agentd.ts';
import { BridgeFailure } from '../../common/bridge.ts';
import { SERVICE_IDS, type ShellPlatform } from '../../common/config.ts';
import { diagnosticsText, errorLines, errorRecords, logTail } from '../../common/diagnostics.ts';
import { ERROR_FILES } from '../../common/log-line.ts';
import { supportDirOf } from '../config.ts';
import { logPath } from '../log.ts';
import type { Ops, OpsContext } from './context.ts';
import { watch } from './events.ts';
import { slotText } from './supervisor.ts';

const ACTIONS = new Set(['restart_backend', 'reveal_logs', 'copy_diagnostics', 'open_onboarding', 'adjust_camera', 'open_data_folder', 'open_config',
  'test_approval_card', 'test_announcement', 'quit']);

const readText = (path: string) => {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return '';
  }
};

/** The file's last `bytes` from the first whole line in them; '' without the file. */
function readTail(path: string, bytes: number): string {
  let fd: number;
  try {
    fd = openSync(path, 'r');
  } catch {
    return '';
  }
  try {
    const size = fstatSync(fd).size, start = Math.max(0, size - bytes), buf = Buffer.alloc(size - start);
    const text = buf.toString('utf8', 0, readSync(fd, buf, 0, buf.length, start));
    return start === 0 ? text : text.slice(text.indexOf('\n') + 1);
  } catch {
    return '';
  } finally {
    closeSync(fd);
  }
}

/** `<devResources>/dev-receipt.json`, read at each call since a deployment replaces it; empty without
 *  one or with any of its four fields missing. */
function devReceipt(devResources: string | null): { devCommit: string; devDirty: boolean; devUiHash: string; devAgentdHash: string } {
  let r: unknown = null;
  try {
    r = devResources === null ? null : JSON.parse(readFileSync(join(devResources, 'dev-receipt.json'), 'utf8'));
  } catch { /* `try?` there: none */ }
  const o = typeof r === 'object' && r !== null ? r as Record<string, unknown> : {};
  return typeof o.commit === 'string' && typeof o.dirty === 'boolean' && typeof o.ui_sha256 === 'string' && typeof o.agentd_sha256 === 'string'
    ? { devCommit: o.commit, devDirty: o.dirty, devUiHash: o.ui_sha256, devAgentdHash: o.agentd_sha256 }
    : { devCommit: '', devDirty: false, devUiHash: '', devAgentdHash: '' };
}

/** The diagnostics' build: CFBundleVersion of `<contents>/Info.plist` (XML, as package_app.py writes it), on Windows (no Info.plist)
 *  the host component's `version`, the same build number; `?` without one, as with no packaged app (`contents` null). */
export function bundleBuild(contents: string | null, platform: ShellPlatform = 'mac'): string {
  if (contents === null) return '?';
  if (platform === 'windows') {
    let version: unknown;
    try {
      version = (JSON.parse(readText(join(contents, 'resources', 'components', 'host', 'component.json'))) as Record<string, unknown>).version;
    } catch { /* none */ }
    return typeof version === 'string' && version !== '' ? version : '?';
  }
  const plist = readText(join(contents, 'Info.plist'));
  return /<key>CFBundleVersion<\/key>\s*<string>([^<]+)<\/string>/.exec(plist)?.[1] ?? '?';
}

export function appOps(ctx: OpsContext): Ops {
  const supportDir = () => {
    if (ctx.config.supportDir === null) throw new BridgeFailure('failed', '未配置数据目录（配置异常）');
    return ctx.config.supportDir;
  };
  const opened = async (path: string) => {
    const error = await ctx.shell.openPath(path);
    if (error !== '') throw new BridgeFailure('failed', error);
  };
  const runtime = ctx.runtime;
  return {
    // Without a coordinator both answer not_implemented.
    ...(runtime && { 'app.runtime': () => runtime.snapshot(), 'app.onRuntime': watch('app.onRuntime', runtime.events) }),
    'app.look': async () => {
      if (!ctx.look) throw new BridgeFailure('offline', '屏幕识读不可用（配置异常）');
      const r = await ctx.look();
      switch (r.kind) {
        case 'requested': return { requestId: r.requestId };
        case 'blocked': throw new BridgeFailure('blocked', r.reason);
        case 'rejected': throw new BridgeFailure('failed', `POST /look status ${r.status} ${r.error}`);
        default: throw new BridgeFailure('offline', '');
      }
    },
    'app.info': () => {
      const hook = ctx.library?.hookCommand ?? '';
      return {
        version: ctx.app.version, buildGit: ctx.app.buildGit ?? '', os: ctx.app.os,
        loadAverage: loadavg()[0], cores: availableParallelism(), source: ctx.config.devResources === null ? 'bundle' : 'dev',
        ...devReceipt(ctx.config.devResources),
        hookInstallSteps: hook === '' ? [] : [{ label: '预览将修改的项', command: `${hook} --dry-run`, terminal: true },
          { label: '确认并执行安装', command: hook, terminal: true }],
      };
    },
    'app.action': async ([name]) => {
      if (typeof name !== 'string') throw new BridgeFailure('invalid_args', 'action name');
      if (!ACTIONS.has(name)) throw new BridgeFailure('not_implemented', name);
      switch (name) {
        case 'restart_backend':
          if (!ctx.supervisor) throw new BridgeFailure('failed', '未配置数据目录（配置异常）');
          ctx.supervisor.restart();
          return null;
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
          const agentd = stateText(ctx.supervisor?.state() ?? { kind: 'stopped' });
          const avatar = stateText(ctx.supervisor?.avatar() ?? { kind: 'stopped' });
          const services = SERVICE_IDS.flatMap((id): [string, string][] => {
            const state = ctx.services?.view(id).state ?? null;
            return state === null ? [] : [[id, slotText(state)]];
          });
          ctx.clipboard.writeText(diagnosticsText(ctx.app.version, ctx.app.build ?? '?', [['agentd', agentd], ['avatar', avatar], ...services],
            errorLines(readText(logPath(support, 'companion')), readText(logPath(support, 'agentd'))), {
              records: errorRecords(readTail(join(support, 'logs', ERROR_FILES.shell), 256 * 1024)),
              // The renderer's run report at its exit can be thousands of lines.
              avatar: logTail(readTail(logPath(support, 'avatar'), 4 * 1024 * 1024)),
              ui: logTail(readTail(logPath(support, 'ui'), 256 * 1024)),
            }));
          return null;
        }
        case 'test_approval_card':
        case 'test_announcement':
          if (!ctx.testCard) throw new BridgeFailure('not_implemented', name);
          if (!ctx.testCard(name === 'test_approval_card' ? 'approval' : 'announcement')) {
            throw new BridgeFailure('failed', '桌面卡片无法显示，请先显示角色');
          }
          return null;
        case 'quit':
          if (!ctx.quit) throw new BridgeFailure('not_implemented', name);
          ctx.quit();
          return null;
        case 'adjust_camera':
          if (!ctx.adjustCamera) throw new BridgeFailure('not_implemented', name);
          if (!ctx.adjustCamera()) throw new BridgeFailure('failed', '角色未显示或当前角色不支持调整镜头');
          return null;
        default:
          // open_onboarding
          if (!ctx.openOnboarding) throw new BridgeFailure('not_implemented', name);
          ctx.openOnboarding();
          return null;
      }
    },
    'app.openQuickInput': () => {
      if (!ctx.openQuickInput) throw new BridgeFailure('failed', '快速输入不可用（配置异常）');
      ctx.openQuickInput();
      return null;
    },
  };
}
