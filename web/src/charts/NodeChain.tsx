import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { stateVisual, type NodeState } from '../domain';
import styles from './NodeChain.module.css';

export interface ChainNode {
  label: string;
  state: Extract<NodeState, 'done' | 'broken' | 'unreachable'>;
  sub?: string;
  tip?: string;
}

export interface NodeChainProps {
  nodes: ChainNode[];
  label: string;
}

export function NodeChain({ nodes, label }: NodeChainProps) {
  const { t } = useTranslation(['charts', 'common']);
  const texts = nodes.map(({ label, state, sub }) => t(sub ? 'node.textSub' : 'node.text', { label, state: stateVisual(state).label, sub: sub ?? '' }));
  // Hidden HTML instead of SVG `<title>`, which browsers would show as a second tooltip.
  const id = useId();
  return (
    <div data-stub="NodeChain" className={styles.root}>
      <span hidden>
        <span id={`${id}title`} data-chart-title="">
          {label}
        </span>
        <span id={`${id}desc`} data-chart-desc="">
          {texts.join(t('sep.group'))}
        </span>
      </span>
      {/* Nodes with a tip are focusable: role=img would hide them from assistive tech. */}
      <ol className={styles.chain} role={nodes.some((n) => n.tip) ? undefined : 'img'} aria-labelledby={`${id}title`} aria-describedby={`${id}desc`}>
        {nodes.map((n, i) => (
          <li key={i} className={styles.item} data-state={n.state}>
            {i > 0 && (
              <span className={styles.link} aria-hidden="true">
                <i />
              </span>
            )}
            <span className={styles.node} data-tip={n.tip} tabIndex={n.tip ? 0 : undefined} aria-label={texts[i]}>
              <span className={styles.dot} aria-hidden="true">
                {n.state === 'broken' ? '✕' : ''}
              </span>
              <span className={styles.label} aria-hidden="true">
                {n.label}
              </span>
              {n.sub && (
                <span className={styles.sub} aria-hidden="true">
                  {n.sub}
                </span>
              )}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}
