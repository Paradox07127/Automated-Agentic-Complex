import { CountdownRing } from '../../charts';
import { formatDuration, type Health } from '../../domain';
import { voiceText } from '../../domain/voiceState';
import { Btn } from '../../ui';
import { useCountdown } from '../approval/useCountdown';
import styles from './HealthChain.module.css';

type NodeKey = 'agentd' | 'runtime' | 'avatar' | 'voice';
/** idle: voice off, or not known to work yet (unknown / probing / cold); not a problem. */
type NodeSt = 'done' | 'broken' | 'unreachable' | 'idle';

/** 链路健康：agentd → 内核 / 宿主（角色）/ 语音三条支路；内核断开只把内核支路画成不可达；节点下写读数。 */
export interface HealthChainProps {
  /** 健康数据 */
  health: Health;
  /** 当前时间，算 agentd 在线时长 */
  now: number;
  /** 总览右栏 / 诊断通栏 / 菜单栏，默认 card */
  layout?: 'card' | 'wide' | 'desk';
  /** 点节点跳到修复处 */
  onNode?: (node: 'agentd' | 'runtime' | 'avatar' | 'voice') => void;
  /** The voice's「重新连接」; without it that button goes to the node like the others. */
  onVoiceReset?: () => void;
  /** The `ssh` and `local` services by name, with their state's text; none shows nothing. */
  services?: { name: string; text: string }[];
}

interface ChainNode {
  key: NodeKey;
  label: string;
  st: NodeSt;
  sub: string;
  fix: string;
  backoff?: number;
}

const ST_TEXT: Record<NodeSt, string> = { done: '在线', broken: '异常', unreachable: '不可达', idle: '未启用或待检测' };
const VOICE_ST: Record<Health['voice']['state'], NodeSt> = { ready: 'done', unreachable: 'broken', off: 'idle', unknown: 'idle', probing: 'idle', cold: 'idle' };
const KERNEL_ERR: Record<string, string> = {
  not_authenticated: '未登录',
  not_installed: '未安装',
  unsupported: '版本不兼容',
  native_login_required: '未登录',
  bundled_cli_missing: '内置文件缺失',
  bundled_runtime_missing: '未安装该内核',
  runtime_protocol_unavailable: '入口不可用',
  api_error: '调用失败',
};

function avatarNode(child: Health['avatar']['child'], fps: number | null, wide: boolean): ChainNode {
  const label = wide ? '桌面角色' : '角色';
  if (typeof child === 'object') {
    return { key: 'avatar', label, st: 'broken', sub: `${child.backoff} s 后重启`, fix: '查看进程', backoff: child.backoff };
  }
  if (child === 'running' || child === 'external') {
    const sub = fps != null ? `${fps} fps` : child === 'external' ? '外部进程' : '运行中';
    return { key: 'avatar', label, st: 'done', sub, fix: '重启角色' };
  }
  if (child === 'starting') return { key: 'avatar', label, st: 'idle', sub: '启动中', fix: '查看进程' };
  if (child === 'port_in_use') return { key: 'avatar', label, st: 'broken', sub: '端口被占用', fix: '查看进程' };
  if (child === 'failed') return { key: 'avatar', label, st: 'broken', sub: '启动失败', fix: '重启角色' };
  return { key: 'avatar', label, st: 'broken', sub: '已停止', fix: '重启角色' };
}

function nodesOf(h: Health, now: number, wide: boolean, retryLeft: number | null): [ChainNode, ChainNode[]] {
  const up = h.agentd.up;
  const root: ChainNode = { key: 'agentd', label: wide ? '后台服务' : '后台', st: up ? 'done' : 'broken', sub: up ? formatDuration(now - h.agentd.started_at) : '无响应', fix: '重启后台服务' };
  const branches: ChainNode[] = [
    { key: 'runtime', label: wide ? '执行内核' : '内核', st: h.runtime.ready ? 'done' : 'broken', sub: h.runtime.ready ? h.runtime.name : (KERNEL_ERR[h.runtime.error ?? ''] ?? '未就绪'), fix: '前往设置重新检测' },
    avatarNode(h.avatar.child, h.avatar.fps, wide),
    { key: 'voice', label: '语音', st: VOICE_ST[h.voice.state], sub: voiceText(h.voice.state, retryLeft), fix: '重新连接' },
  ];
  // agentd down: every branch is unreachable, not broken on its own.
  return [root, up ? branches : branches.map((b) => ({ ...b, st: 'unreachable' as const, sub: '不可达', backoff: undefined }))];
}

export function HealthChain({ health, now, layout = 'card', onNode, onVoiceReset, services = [] }: HealthChainProps) {
  const wide = layout === 'wide';
  const retryLeft = useCountdown(health.voice.retryAfterS);
  const [root, branches] = nodesOf(health, now, wide, retryLeft);
  const bad = [root, ...branches].filter((n) => n.st === 'broken');
  const allDone = root.st === 'done' && branches.every((b) => b.st === 'done');
  const node = (n: ChainNode) => {
    const inner = (
      <>
        <span className={styles.dot} data-st={n.st} aria-hidden="true">
          {n.st === 'broken' ? '✕' : ''}
        </span>
        <span className={styles.label}>{n.label}</span>
        {n.backoff ? <CountdownRing secondsLeft={n.backoff} windowS={n.backoff} size="mini" label="后重启" /> : <span className={styles.sub}>{n.sub}</span>}
      </>
    );
    const aria = `${n.label}：${ST_TEXT[n.st]}，${n.sub}`;
    const actionTip = n.st === 'done' ? '点击查看详情' : '点击查看或处理';
    return onNode ? (
      <button type="button" className={styles.node} data-st={n.st} aria-label={aria} title={`${n.label} │ ${n.sub}\n${actionTip}`} onClick={() => onNode(n.key)}>
        {inner}
      </button>
    ) : (
      <span className={styles.node} data-st={n.st} aria-label={aria}>
        {inner}
      </span>
    );
  };
  return (
    <div data-stub="HealthChain" data-layout={layout} className={styles.root}>
      <div className={styles.chain} role="list" aria-label="运行链路：后台服务分三条支路">
        <span className={styles.root0} role="listitem">
          {node(root)}
        </span>
        <span className={styles.stem} data-st={root.st} aria-hidden="true" />
        <span className={styles.branches}>
          {branches.map((b) => (
            <span key={b.key} role="listitem" className={styles.branch} data-st={b.st}>
              <i className={styles.line} aria-hidden="true" />
              {node(b)}
            </span>
          ))}
        </span>
      </div>
      {layout !== 'desk' && (
        <div className={styles.foot}>
          {bad.length === 0 ? (
            <span className={styles.ok}>{allDone ? '✓ 全部在线' : '✓ 核心服务在线'}</span>
          ) : (
            bad.slice(0, 2).map((n) => (
              <span key={n.key} className={styles.issue}>
                <span className={styles.bad}>
                  ✕ {n.label}
                  {n.sub}
                </span>
                <span className={styles.t3}>{n === root ? '三条支路都不可达' : '只影响这一支'}</span>
                {onNode && (
                  <Btn variant="link" onClick={() => (n.key === 'voice' && onVoiceReset ? onVoiceReset() : onNode(n.key))}>
                    {n.fix}
                  </Btn>
                )}
              </span>
            ))
          )}
          {services.length > 0 && <span className={styles.services}>{services.map((s) => `${s.name} │ ${s.text}`).join('  ')}</span>}
        </div>
      )}
    </div>
  );
}
