// 产物 (RewardsNode): the shown version and its verdict, how many were opened, a tile per file with its check bar, the
// version chain folded below; a file's right-click menu opens, reveals, copies its path or writes the previous version back.
import { useState, type CSSProperties, type KeyboardEvent, type MouseEvent } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { revealText } from '../../bridge/platformText';
import { formatClock, type Artifact, type Delivery } from '../../domain';
import i18next from '../../i18n';
import { Btn, ContextMenu, Dialog, Fold, Icon, InfoTip, SecHead, type MenuItem } from '../../ui';
import { GameSeg } from '../../ui/game';
import type { NativeOff } from './actions';
import { Box, Micro } from './Glyphs';
import styles from './Artifacts.module.css';
import detail from './Detail.module.css';

export interface ArtifactsProps {
  deliveries: Delivery[];
  canReveal: boolean;
  nativeOff: NativeOff;
  onOpen: (path: string) => void;
  onReveal: (path: string) => void;
  onCopy: (path: string) => void;
  onRevert: (d: Delivery, a: Artifact) => void;
}

const check = (a: Artifact) =>
  i18next.t(a.validation ? (a.validation.ok ? 'tasks:artifacts.check.passed' : 'tasks:artifacts.check.failed') : a.self_checked ? 'tasks:artifacts.check.self' : 'tasks:artifacts.check.none');
const bar = (a: Artifact) => (a.validation ? (a.validation.ok ? 'var(--ef-mission-accent)' : 'var(--ef-danger-vivid)') : 'var(--ef-g-lock)');
const verdict = (d: Delivery) =>
  d.state === 'accepted'
    ? d.decided_at ? i18next.t('tasks:artifacts.verdict.acceptedAt', { time: formatClock(d.decided_at) }) : i18next.t('tasks:artifacts.verdict.accepted')
    : i18next.t(d.state === 'rejected' ? 'tasks:artifacts.verdict.rejected' : 'tasks:artifacts.verdict.pending');

interface MenuAt {
  x: number;
  y: number;
  a: Artifact;
}

export function Artifacts({ deliveries, canReveal, nativeOff, onOpen, onReveal, onCopy, onRevert }: ArtifactsProps) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const sorted = [...deliveries].sort((a, b) => a.version - b.version);
  const [shown, setShown] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuAt | null>(null);
  const [revert, setRevert] = useState<Artifact | null>(null);
  const d = sorted.find((x) => x.id === shown) ?? sorted.at(-1);
  if (!d) return null;
  const open = d.artifacts.filter((a) => a.opened).length;
  const where = t('shell:platform.mac.fileManager');
  const openOff = nativeOff.artifact;
  const at = (e: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>, a: Artifact) => {
    const r = e.currentTarget.getBoundingClientRect();
    const x = 'clientX' in e && e.clientX ? e.clientX : r.left + r.width / 2;
    const y = 'clientY' in e && e.clientY ? e.clientY : r.bottom;
    setMenu({ x, y, a });
  };
  const items = (a: Artifact): MenuItem[] => [
    { kind: 'head', label: a.name },
    { kind: 'item', label: t('common:actions.open'), disabled: !!openOff, reason: openOff, onSelect: () => onOpen(a.absolute_path) },
    ...(canReveal ? [{ kind: 'item' as const, label: revealText(t('artifacts.reveal', { where })), onSelect: () => onReveal(a.absolute_path) }] : []),
    { kind: 'item', label: t('artifacts.copyPath'), disabled: !!nativeOff.copy, reason: nativeOff.copy, onSelect: () => onCopy(a.absolute_path) },
    ...(a.version > 1 && !d.redacted ? [{ kind: 'item' as const, label: t('artifacts.revertTo', { version: a.version - 1 }), danger: true, onSelect: () => setRevert(a) }] : []),
  ];
  const checked = d.verification_source === 'auto' ? t('verify.auto') : t('verify.none');
  return (
    <>
      <SecHead
        title={t('artifacts.title')}
        count={d.artifacts.length}
        right={<InfoTip>{canReveal ? revealText(t('artifacts.tip.reveal', { check: checked, where })) : t('artifacts.tip.plain', { check: checked })}</InfoTip>}
      />
      <div className={styles.rw}>
        <Box className={styles.wm} />
        <div className={styles.lb}>
          <span className={styles.v}>v{d.version}</span>
          <small>{verdict(d)}</small>
          <small>
            <Trans t={t} i18nKey="artifacts.viewed" values={{ opened: open, total: d.artifacts.length }} components={{ num: <span className="num" /> }} />
          </small>
          <Micro />
        </div>
        {d.redacted ? (
          <p className={detail.desc} data-dim="" role="status">
            {t('artifacts.redacted')}
          </p>
        ) : (
          <div className={styles.files} role="group" aria-label={t('artifacts.title')}>
            {d.artifacts.map((a) => (
              <button
                key={a.absolute_path}
                type="button"
                className={styles.fc}
                data-off={openOff ? '' : undefined}
                title={openOff ? `${a.path} │ ${openOff}` : `${a.path} │ ${check(a)} │ v${a.version}`}
                onClick={() => !openOff && onOpen(a.absolute_path)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  at(e, a);
                }}
                onKeyDown={(e) => {
                  if (e.key === 'ContextMenu' || (e.key === 'F10' && e.shiftKey)) {
                    e.preventDefault();
                    at(e, a);
                  }
                }}
              >
                <span className={styles.tl} style={{ '--rar': bar(a) } as CSSProperties}>
                  <Icon name={/\.(csv|json)$/i.test(a.name) ? 'grid' : 'file'} size={32} />
                  <span className={styles.ext} aria-hidden="true">
                    {a.name.split('.').pop()}
                  </span>
                </span>
                {!a.opened && <span className={styles.seen} title={t('artifacts.unopened')} />}
                <b>{a.name}</b>
                <small>{check(a)}</small>
              </button>
            ))}
          </div>
        )}
      </div>
      {sorted.length > 1 && (
        <Fold id="versions" label={t('artifacts.versions')} count={sorted.length} summary={`v${sorted[0]?.version} → v${sorted.at(-1)?.version}`}>
          <GameSeg label={t('artifacts.chain')} value={d.id} options={sorted.map((x) => ({ value: x.id, label: `v${x.version} ${verdict(x)}` }))} onChange={setShown} />
        </Fold>
      )}
      <ContextMenu label={menu?.a.name ?? ''} items={menu ? items(menu.a) : []} at={menu} onClose={() => setMenu(null)} />
      <Dialog
        open={revert != null}
        danger
        title={t('artifacts.revert.title', { name: revert?.name ?? '', version: (revert?.version ?? 2) - 1 })}
        onClose={() => setRevert(null)}
        footer={
          <>
            <Btn variant="secondary" kbd="esc" onClick={() => setRevert(null)}>
              {t('artifacts.revert.cancel')}
            </Btn>
            <Btn
              variant="danger"
              onClick={() => {
                if (revert) onRevert(d, revert);
                setRevert(null);
              }}
            >
              {t('artifacts.revert.confirm')}
            </Btn>
          </>
        }
      >
        <p>{t('artifacts.revert.body', { next: (revert?.version ?? 1) + 1, version: revert?.version ?? '' })}</p>
      </Dialog>
    </>
  );
}
