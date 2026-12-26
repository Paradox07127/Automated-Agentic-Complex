import { useId } from 'react';
import { useTranslation } from 'react-i18next';
import { stateVisual, type NodeState } from '../domain';
import styles from './NodeChain.module.css';

export interface ChainNode {
  label: string;
  state: Extract<NodeState, 'done' | 'broken' | 'unreachable'>;
  sub?: string;
}

interface NodeChainProps {
  nodes: ChainNode[];
  label: string;
}

export function NodeChain({ nodes, label }: NodeChainProps) {
  const { t } = useTranslation('charts');
  const texts = nodes.map(({ label, state, sub }) => t(sub ? 'node.textSub' : 'node.text', { label, state: stateVisual(state).label, sub: sub ?? '' }));
  const id = useId();
  return (
    <div data-stub="NodeChain" className={styles.root}>
      <span hidden id={id}>{texts.join(t('sep.group'))}</span>
      <ol className={styles.chain} role="img" aria-label={label} aria-describedby={id}>
        {nodes.map((n, i) => (
          <li key={i} className={styles.item} data-state={n.state}>
            {i > 0 && (
              <span className={styles.link} aria-hidden="true">
                <i />
              </span>
            )}
            <span className={styles.node}>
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
