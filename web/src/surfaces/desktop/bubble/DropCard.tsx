import { useTranslation } from 'react-i18next';
import type { DropItem } from '../../../bridge';
import { Btn } from '../../../ui/Btn';
import { Icon } from '../../../ui/Icon';
import { CloseKey } from '../../../ui/game';
import { Paper } from '../../../ui/Paper';
import { selectionSay } from '../cmd/input/selection';
import type { DropAct, DropKind } from './drop';
import { MAX_SAY } from '../../../../../protocol/ui-bridge/desktop.mts';
import paper from './ConfirmCard.module.css';
import styles from './DropCard.module.css';

export interface DropCardProps {
  kind: DropKind;
  items: DropItem[];
  /** Her side left items out or clipped a text; only the clipped text is shown. */
  truncated: boolean;
  /** The choices after 问角色…, the primary last. */
  acts: DropAct[];
  tail?: 'left' | 'right' | 'bottom' | null;
  /** The choice on its way out; the others wait. */
  busy: DropAct | 'ask' | null;
  /** agentd is still scoping the drop: every choice waits, the primary one spinning. */
  waiting?: boolean;
  /** Why the last choice did not go out; the card stays. */
  note: string | null;
  onAct: (a: DropAct | 'ask') => void;
  /** ✕. */
  onClose: () => void;
}

/** Each choice's word; text takes the selection actions' own. */
const LABEL = {
  read: 'bubble.drop.read', analyze: 'bubble.drop.analyze', readPage: 'bubble.drop.readPage',
  explain: 'quickInput.action.explain', translate: 'quickInput.action.translate',
} as const;
const FOLDER_LABEL = { read: 'bubble.drop.readFolder', analyze: 'bubble.drop.analyzeFolder' } as const;

/** A link's host and its path, or the whole text when it does not parse. */
function hostPath(url: string): { host: string; path: string } {
  try {
    const u = new URL(url);
    return { host: u.host, path: u.pathname === '/' ? '' : u.pathname };
  } catch {
    return { host: url, path: '' };
  }
}

function Item({ item, kind }: { item: DropItem; kind: DropKind }) {
  if (item.kind === 'url') {
    const { host, path } = hostPath(item.url);
    return (
      <li className={styles.item} title={item.url}>
        <Icon name="g-link" size={16} />
        <span>
          <span className={styles.host}>{host}</span>
          {path && <span className={styles.path}>{path}</span>}
        </span>
      </li>
    );
  }
  if (item.kind === 'text') return null;
  return (
    <li className={styles.item} title={item.path}>
      <Icon name={kind === 'folder' ? 'folder' : 'file'} size={16} />
      <span className={styles.name}>{item.name}</span>
    </li>
  );
}

/**
 * 拖给角色: what a drop on her offers, on the approval card's paper and tape: what was dropped (each name whole, a link as its
 * host over its path, the full path or address on hover), 问角色… and the choices for that kind, ✕ to put it away.
 */
export function DropCard({ kind, items, truncated, acts, tail = null, busy, waiting = false, note, onAct, onClose }: DropCardProps) {
  const { t } = useTranslation(['surfaces', 'common']);
  const label = (a: DropAct) => t(kind === 'folder' && (a === 'read' || a === 'analyze') ? FOLDER_LABEL[a] : LABEL[a]);
  const text = items[0]?.kind === 'text' ? items[0].text : null;
  // The overflow line speaks of a cut text; a drop that left files out says nothing of it.
  const cut = text != null && (truncated || acts.some((a) => (a === 'explain' || a === 'translate') && [...selectionSay(a, text).text].length > MAX_SAY));
  return (
    <div className={paper.card} data-theme="light" data-region="" data-drop="" data-tail={tail ?? undefined} role="dialog" aria-label={t('bubble.drop.tag')}>
      <Paper priority={1}>
      <p className={styles.tag}>
        <span aria-hidden="true">◆</span> {t('bubble.drop.tag')}
        <CloseKey box={{ width: 22, height: 22 }} label={t('common:actions.close')} onClick={onClose} />
      </p>
      <div className={paper.scroll}>
        {text != null ? (
          <q className={styles.quote}>{text}</q>
        ) : (
          <ul className={styles.items} data-many={items.length > 1 || undefined}>
            {items.map((i, n) => (
              <Item key={n} item={i} kind={kind} />
            ))}
          </ul>
        )}
      </div>
      {cut && <p className={styles.cut}>{t('quickInput.overflow')}</p>}
      {note && <p className={paper.err} role="alert">{note}</p>}
      <div className={styles.row}>
        <span className={styles.ask}>
          <Btn variant="text" size="sm" loading={busy === 'ask'} disabled={waiting || (busy != null && busy !== 'ask')} onClick={() => onAct('ask')}>
            {t('bubble.drop.ask')}
          </Btn>
        </span>
        {acts.map((a, n) => (
          <Btn key={a} variant={n === acts.length - 1 ? 'primary' : 'secondary'} size="sm" loading={busy === a || (waiting && n === acts.length - 1)}
            disabled={waiting || (busy != null && busy !== a)} onClick={() => onAct(a)}>
            {label(a)}
          </Btn>
        ))}
      </div>
      </Paper>
      {tail && (
        <svg className={styles.tail} viewBox="0 0 12 10" aria-hidden="true">
          <path d="M0 0h12L2 10z" />
        </svg>
      )}
    </div>
  );
}
