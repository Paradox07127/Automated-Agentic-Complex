import type { ReactNode } from 'react';
import type { PermissionKind } from '../../bridge';
import { Btn, InfoTip } from '../../ui';
import type { PluginId } from '../../shell/plugins';
import { pluginKey, usePlugins } from '../../shell/plugins';
import { useControls } from './controls';
import { useSettings } from './ctx';
import { labelOf } from './registry';
import band from './band.module.css';
import styles from './rows.module.css';

/** `desc`, the line under the name, says in one sentence what switching it on gives; `tip`, the ⓘ, says what it reads and sends, what it needs and costs, and that it waits for a restart. */
export const BAND: Record<PluginId, { desc: string; tip: string; perms?: PermissionKind[] }> = {
  light_ai: { desc: '让角色能和你对话、记住你说过的事，并在合适的时候主动搭话。',
    tip: '日常对话、记忆与主动交互均依赖此开关（不限所选执行内核）。对话内容将发送至当前所选内核与模型，按模型实际用量计费，需先配置模型账号；关闭后角色无法对话。修改后需重启后台服务生效。' },
  voice: { desc: '让角色念出回答，按住快捷键对角色说话。', perms: ['microphone'],
    tip: '回答由「设置 › 服务 › 语音合成」选的提供方念出，所有角色共用；按住语音输入需要麦克风权限。关闭后只显示文字。修改后需重启后台服务生效。' },
  screen_awareness: { desc: '让角色了解你正在用哪个窗口、在做什么，用来主动搭话和生成每日简报。', perms: ['accessibility', 'screenRecording'],
    tip: '开启后将在本机持续读取前台窗口与活动摘要，只占用少量本机 CPU；仅下方开启的项会发送至模型。需要辅助功能与屏幕录制权限。关闭后将减少主动交互触发时机，且每日简报无活动素材可用。修改后需重启后台服务生效。' },
  screen_reading: { desc: '按快捷键时，让角色读一次当前屏幕、选中的文字或剪贴板。', perms: ['screenRecording'],
    tip: '仅在主动触发识读快捷键时读取屏幕画面、选中文本或剪贴板内容，日常不持续采集。需要屏幕录制权限。若开启「屏幕识读时附带截图」，每次消耗 1 张每日截图配额。修改后需重启后台服务生效。' },
  coding_sessions: { desc: '让角色读取本机 Claude Code 与 Codex 的会话记录，跟进你交给它们的任务进度。',
    tip: '开启「读取智能体会话」时读取本机 Claude Code 与 Codex 的会话日志以同步运行进度；在终端安装一次 hook 后可在桌面审批 Claude Code 的权限请求，Codex 仍在其自身界面审批。会话详情在本机保留 48 小时；关闭「读取智能体会话」时将清除已存内容。修改后需重启后台服务生效。' },
  daily_brief: { desc: '每天根据前一天的屏幕感知记录，自动写好日报和周报。',
    tip: '每日/每周到达设定时间后，汇总屏幕感知记录并在「每日简报」页生成总结，每次生成调用 1 次模型。未开启屏幕感知时无法生成内容。修改后需重启后台服务生效。' },
  computer_use: { desc: '让角色在你授权的窗口里替你点击和输入。', perms: ['accessibility', 'screenRecording'],
    tip: '允许角色在明确授权的窗口中执行点击与文本输入操作，需要辅助功能与屏幕录制权限。因每步均需向模型提交窗口截图，模型用量高于普通对话。修改后需重启后台服务生效。' },
  personal_agent: { desc: '让角色在后台完成较长的任务，也可以设定定时任务。',
    tip: '将复杂任务交给后台执行或配置周期性定时任务。需至少授权一个可访问文件夹，角色仅能读取下方授权目录中的文件；执行消耗按模型实际用量计费。修改后需重启后台服务生效。' },
  external_access: { desc: '让本机其他智能体通过 MCP 或命令行和角色对话。',
    tip: '允许本机其他智能体通过 MCP 或 CLI 接入并与角色交互，不需要额外系统权限；每次外部调用均使用当前已配置的模型额度。修改后需重启后台服务生效。' },
  motion_generation: { desc: '用一句文字描述，为角色生成新的动作。',
    tip: '根据文本描述生成角色动画，只调用你自建的外部动作生成服务（通常部署于配备 GPU 的环境）。服务地址与令牌可在「设置 › 服务」中配置。修改后需重启后台服务生效。' },
  motion_capture: { desc: '从视频里提取身体、手指和表情动作，套用到当前角色上。',
    tip: '解析视频中的身体姿态、3D 手指与面部眼神，经二次元风格重定向后直接驱动当前角色。仅在你主动提取视频时调用动捕服务，可在「设置 › 服务」连接本机极速（CoreML）或远程高精度 GPU 动捕服务。修改后需重启后台服务生效。' },
  harness_bridge: { desc: '改用本机已安装的 Claude Code、Codex 或 ACP 智能体来执行对话和任务。',
    tip: '开启后可将执行内核切换为本机 Codex、Claude Code 或 ACP 智能体，需先在本机安装并登录对应 CLI，使用它们自身的账号与额度；关闭时仅使用内置 Pi 内核。修改后需重启后台服务生效。' },
};

export interface BandProps {
  plugin: PluginId;
  /** The child rows' names, for the folded line while the capability is off. */
  fold?: string;
  /** Override whether child rows show (onboarding reads saved config directly instead of running plug-ins). */
  open?: boolean;
  children?: ReactNode;
}

/** A capability's parent switch band (TitleNode): name, ⓘ, the one-line description, the permissions it needs (✕ when not granted) and the switch; its rows below while on, one folded line while off. */
export function Band({ plugin, fold, open, children }: BandProps) {
  const { perms, hl, goRow, native, model, agentdOff } = useSettings();
  const c = useControls();
  const id = pluginKey(plugin);
  const b = BAND[plugin];
  // Rows open once the switch is saved on, before the backend restarts into it; a switch saved off keeps them while it still runs.
  const running = usePlugins()[plugin];
  const saved = model.vals[id] === true;
  const on = open ?? (saved || running);
  const need = perms.filter((p) => b.perms?.includes(p.kind));
  return (
    <>
      <div
        id={`set-${id}`}
        role="group"
        aria-labelledby={`set-${id}-title`}
        className={[styles.band, band.band, hl === id && styles.hl].filter(Boolean).join(' ')}
        data-row={id}
        data-nav-target={`set-${id}`}
      >
        <div>
          <h4 className={band.bt}>
            <span id={`set-${id}-title`}>{labelOf(id)}</span>
            <InfoTip>{b.tip}</InfoTip>
            {saved && !running && (
              <>
                <span className={styles.mark} data-k="re">
                  ⟳ 重启后台后生效
                </span>
                <Btn size="sm" loading={model.restarting} disabled={agentdOff} disabledReason="后台服务没有运行" onClick={() => void model.restartBackend()}>
                  重启后台服务
                </Btn>
              </>
            )}
          </h4>
          <div className={band.bw}>{b.desc}</div>
        </div>
        <div className={band.bctl}>
          {need.map((p) =>
            p.state === 'granted' || p.state === 'loading' || p.state === 'unread' ? (
              <span key={p.kind} className={band.need}>
                {p.label}
              </span>
            ) : (
              <button key={p.kind} type="button" className={band.need} data-miss="" title={`${p.label}没开，去系统权限`} onClick={() => goRow(p.kind, 'perm')}>
                ✕ {p.label}
              </button>
            ),
          )}
          {c.toggle(id, labelOf(id), !native, '还没读到设置')}
        </div>
      </div>
      {on
        ? children
        : fold && (
            <div className={band.fold}>开启后可设置：{fold}</div>
          )}
    </>
  );
}
