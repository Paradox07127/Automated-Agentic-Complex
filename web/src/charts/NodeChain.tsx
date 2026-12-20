import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import i18next from '../i18n';
import { stateVisual, type NodeState } from '../domain';
import common from './chart.module.css';
import styles from './NodeChain.module.css';

/** One node; `waiting` overlays the "等你" mark on any node. */
export interface ChainNode {
  label: string;
  state: NodeState;
  sub?: string;
  tip?: string;
  waiting?: boolean;
}

/** Span between two nodes, weighted by real duration; `open` = still running. */
export interface ChainSegment {
  weight: number;
  label?: string;
  open?: boolean;
}

/** 节点链：已到达实心、当前画墨框、等你叠加黄块 ◆、断点黄块 ✕，下游虚线「不可达」；可按真实时长画比例段。 */
export interface NodeChainProps {
  /** 节点 */
  nodes: ChainNode[];
  /** 读屏名称，例如「交付状态」 */
  label: string;
  /** 节点之间的比例段（长度 = nodes.length − 1） */
  segments?: ChainSegment[];
  /** compact 把段时长放第二行，默认 main */
  size?: 'main' | 'compact';
  /** 类别，只写进 data-category；当前节点用进行中蓝 */
  category?: 'mission' | 'neutral';
}

/** Effective node states: everything after the first break is unreachable. */
function chainStates(nodes: ReadonlyArray<Pick<ChainNode, 'state'>>): NodeState[] {
  const broken = nodes.findIndex((n) => n.state === 'broken');
  return nodes.map((n, i) => (broken >= 0 && i > broken ? 'unreachable' : n.state));
}

const subOf = (n: ChainNode, st: NodeState) => (st === 'unreachable' && n.state !== 'unreachable' ? i18next.t('charts:node.unreachable') : n.sub);

/** Read-out of one node: name, state (or 等你) and its sub line. */
function nodeText(n: ChainNode, st: NodeState): string {
  const sub = subOf(n, st);
  const state = n.waiting || st === 'waiting' ? i18next.t('common:status.pending') : stateVisual(st).label;
  return sub ? i18next.t('charts:node.textSub', { label: n.label, state, sub }) : i18next.t('charts:node.text', { label: n.label, state });
}

export function NodeChain({ nodes, label, segments, size = 'main', category }: NodeChainProps) {
  const { t } = useTranslation(['charts', 'common']);
  const states = chainStates(nodes);
  const broken = states.indexOf('broken');
  // Narrow chains: a span label between two close nodes would be clipped, so durations go on a second line.
  const segBelow = size !== 'main';
  const segLabels = (segments ?? []).map((s) => s.label).filter((l): l is string => !!l);
  // Main-size span labels sit inside the aria-hidden links, so the description carries them between the nodes.
  const desc = nodes
    .flatMap((n, i) => {
      const span = segBelow ? undefined : segments?.[i - 1]?.label;
      return span ? [span, nodeText(n, states[i] ?? n.state)] : [nodeText(n, states[i] ?? n.state)];
    })
    .join(t('sep.group'));
  // Hidden HTML instead of SVG `<title>`, which browsers would show as a second tooltip.
  const id = useId();
  const named = { 'aria-labelledby': `${id}title`, 'aria-describedby': `${id}desc` };
  return (
    <div data-stub="NodeChain" data-size={size} data-category={category} className={styles.root}>
      <span hidden>
        <span id={named['aria-labelledby']} data-chart-title="">
          {label}
        </span>
        <span id={named['aria-describedby']} data-chart-desc="">
          {desc}
        </span>
      </span>
      {/* Nodes with a tip are focusable: role=img would hide them from assistive tech. */}
      <ol className={styles.chain} role={nodes.some((n) => n.tip) ? undefined : 'img'} {...named}>
        {nodes.map((n, i) => {
          const st = states[i] ?? n.state;
          const wait = n.waiting || st === 'waiting';
          const sub = subOf(n, st);
          const seg = i > 0 ? segments?.[i - 1] : undefined;
          const text = nodeText(n, st);
          return (
            <li key={i} className={styles.item} data-state={st} data-waiting={wait || undefined} style={seg ? { flexGrow: Math.max(0.2, seg.weight) } : undefined}>
              {i > 0 && (
                <span className={styles.link} data-dash={(broken >= 0 && i > broken) || undefined} data-open={seg?.open || undefined} aria-hidden="true">
                  <i />
                  {seg?.label && !segBelow && <span className={styles.segLabel}>{seg.label}</span>}
                </span>
              )}
              <span className={`${styles.node} ${common.tip}`} data-tip={n.tip} tabIndex={n.tip ? 0 : undefined} aria-label={text}>
                <span className={styles.dot} aria-hidden="true">
                  {st === 'broken' ? '✕' : st === 'ok' ? '✓' : ''}
                </span>
                <span className={styles.label} aria-hidden="true">
                  {n.label}
                </span>
                {(sub || wait) && (
                  <span className={styles.sub} aria-hidden="true">
                    {sub ?? t('common:status.pending')}
                  </span>
                )}
              </span>
            </li>
          );
        })}
      </ol>
      {segBelow && segLabels.length > 0 && <p className={styles.segLine}>{segLabels.join(' │ ')}</p>}
    </div>
  );
}
