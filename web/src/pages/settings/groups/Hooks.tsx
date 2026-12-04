import { useEffect, useState } from 'react';
import { getBridge, type AppInfo } from '../../../bridge';
import { disconnectHooks, failure } from '../api';
import { useSettings } from '../ctx';
import type { Hook } from '../diag';
import { Btn } from '../../../ui';
import { StatusLamp } from '../../../ui/game';
import { SetRow } from '../SetRow';
import { runInTerminal } from '../terminal';
import styles from '../groups.module.css';

type Step = AppInfo['hookInstallSteps'][number];

/** Stand-ins for the dry run and install when the app gives no installer; their buttons stay disabled. */
const NO_INSTALLER: Step[] = [
  { label: '预览将修改的项', command: '', terminal: true },
  { label: '确认并执行安装', command: '', terminal: true },
];

/** The app's installer steps aimed at Claude Code. */
function installSteps(installer: Step[]): Step[] {
  return installer.length ? installer.map((s) => (s.terminal ? { ...s, command: `${s.command} --target claude` } : s)) : NO_INSTALLER;
}

function tag(h: Hook) {
  if (h.installed == null) return <StatusLamp size="sm" state="idle" label="无法检查" />;
  return h.installed ? <StatusLamp size="sm" state="ok" label="已安装" /> : <StatusLamp size="sm" state="idle" label="未安装" />;
}

/** Claude Code's approval hook under 智能体会话: installed or not from `/diag/state`, the install steps while it is not, removal through agentd. */
export function HookRows() {
  const { model, ro, diag, reload } = useSettings();
  const bridge = getBridge();
  const [installer, setInstaller] = useState<Step[] | null>(null);
  useEffect(() => {
    let live = true;
    void bridge.app.info().then((i) => live && setInstaller(i.hookInstallSteps));
    return () => {
      live = false;
    };
  }, [bridge]);
  const missing = installer?.length === 0;
  const run = (s: Step) =>
    void runInTerminal(bridge, s.command).then(
      (how) => model.notify({ message: how === 'ran' ? `已在终端运行：${s.label}` : '已复制命令，请粘贴至终端运行' }),
      () => model.notify({ message: '当前环境无法直接打开终端或写入剪贴板', severity: 'warning' }),
    );
  const uninstall = () =>
    model.ask({
      title: '卸载 Claude Code 审批 hook？',
      note: '只移除 Agentic Complex 的审批 hook；会话记录保留。',
      confirmLabel: '卸载',
      onConfirm: () =>
        disconnectHooks('claude').then(
          () => {
            reload('diag');
            model.notify({ message: '已卸载 Claude Code 审批 hook' });
          },
          (e) => model.notify({ message: `没能卸载 Claude Code 审批 hook：${failure(e).text}`, severity: 'danger', persistent: true }),
        ),
    });

  const h = diag.hooks?.claude ?? null;
  return (
    <SetRow
      id="hooks"
      title="Claude Code 桌面审批"
      desc={h == null ? '—' : '仅用于在桌面审批 Claude Code 的权限请求'}
      indent
      control={
        <>
          {h && tag(h)}
          {h?.installed && <Btn onClick={uninstall}>卸载</Btn>}
          <Btn onClick={() => reload('diag')}>重新检测</Btn>
        </>
      }
    >
      {h && h.installed !== true && (
        <ol className={styles.files} aria-label="Claude Code 审批 hook 安装步骤">
          {installSteps(installer ?? []).map((s, i) => (
            <li key={s.label}>
              <span className={styles.t2} title={s.command || undefined}>
                {i + 1}. {s.label}
              </span>
              <Btn go disabled={ro || !s.command} onClick={() => run(s)}>
                在终端运行
              </Btn>
            </li>
          ))}
          {missing && <li className={styles.t2}>这个版本没有提供安装命令</li>}
        </ol>
      )}
    </SetRow>
  );
}
