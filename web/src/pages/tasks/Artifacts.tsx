// 产物 as the mission's reward strip at the bottom of the detail (交付的东西): one item cell per file of the latest version
// with its version in the corner, bright until opened; the pointed-at file's name and how far you got with it beside them.
// A cell's right-click menu opens, reveals, copies its path or writes the previous version back.
import { useState, type KeyboardEvent, type MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { revealText } from '../../bridge/platformText';
import type { Artifact, Delivery } from '../../domain';
import { formatClock } from '../../../../protocol/ui-bridge/time.mts';
import { failedChecks } from '../../features/delivery';
import i18next from '../../i18n';
import { Btn, ContextMenu, Dialog, type MenuItem } from '../../ui';
import { ItemSlot, KitGlyph } from '../../ui/game';
import type { NativeOff } from './actions';
import { versionWord } from './Papers';
import styles from './Artifacts.module.css';

interface ArtifactsProps {
  /** The latest version. */
  delivery: Delivery;
  canReveal: boolean;
  nativeOff: NativeOff;
  onOpen: (path: string) => void;
  onReveal: (path: string) => void;
  onCopy: (path: string) => void;
  /** Settles once agentd has answered; until then that file cannot be restored again. */
  onRevert: (d: Delivery, a: Artifact) => void | Promise<unknown>;
}

const check = (a: Artifact) => {
  const failed = a.validation?.ok === false ? failedChecks(a) : '';
  if (failed) return i18next.t('tasks:artifacts.check.failedWith', { problems: failed });
  return i18next.t(a.validation ? (a.validation.ok ? 'tasks:artifacts.check.passed' : 'tasks:artifacts.check.failed') : a.self_checked ? 'tasks:artifacts.check.self' : 'tasks:artifacts.check.none');
};
const verdict = (d: Delivery) =>
  d.state === 'accepted'
    ? d.decided_at ? i18next.t('tasks:artifacts.verdict.acceptedAt', { time: formatClock(d.decided_at) }) : i18next.t('tasks:artifacts.verdict.accepted')
    : i18next.t(d.state === 'rejected' ? 'tasks:artifacts.verdict.rejected' : 'tasks:artifacts.verdict.pending');

interface MenuAt {
  x: number;
  y: number;
  a: Artifact;
}

export function Artifacts({ delivery: d, canReveal, nativeOff, onOpen, onReveal, onCopy, onRevert }: ArtifactsProps) {
  const { t } = useTranslation(['tasks', 'common', 'plugins', 'shell']);
  const [hot, setHot] = useState<string | null>(null);
  const [menu, setMenu] = useState<MenuAt | null>(null);
  const [revert, setRevert] = useState<Artifact | null>(null);
  const [reverting, setReverting] = useState<Readonly<Record<string, true>>>({});
  const where = t('shell:platform.mac.fileManager');
  const openOff = nativeOff.artifact;
  // The name beside the cells: the one pointed at, else the first not yet opened.
  const named = d.artifacts.find((a) => a.absolute_path === hot) ?? d.artifacts.find((a) => !a.opened) ?? d.artifacts[0];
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
    ...(a.version > 1 && !d.redacted
      ? [{ kind: 'item' as const, label: t('artifacts.revertTo', { version: a.version - 1 }), danger: true, ...(reverting[a.absolute_path] ? { disabled: true, reason: t('artifacts.reverting', { version: a.version - 1 }) } : {}), onSelect: () => setRevert(a) }]
      : []),
  ];
  const sendRevert = (a: Artifact) => {
    setReverting((r) => ({ ...r, [a.absolute_path]: true }));
    void Promise.resolve(onRevert(d, a)).finally(() =>
      setReverting((r) => Object.fromEntries(Object.entries(r).filter(([p]) => p !== a.absolute_path)) as Record<string, true>),
    );
  };
  const checked = d.verification_source === 'auto' ? t('verify.auto') : t('verify.none');
  const seen = (a: Artifact) => t(a.opened ? 'artifacts.opened' : 'artifacts.unopened');
  const tip = (a: Artifact) => [a.path, `v${d.version} ${verdict(d)}`, check(a), checked, seen(a)].join(' │ ');
  return (
    <section className={styles.rw} aria-label={t('artifacts.title')}>
      <div className={styles.lab}>{t('artifacts.strip')}</div>
      <div className={styles.bar}>
        {d.redacted ? (
          <p className={styles.gone} role="status">
            {t('artifacts.redacted')}
          </p>
        ) : (
          <>
            <div className={styles.items} role="group" aria-label={t('artifacts.title')}>
              {d.artifacts.map((a) => (
                <button
                  key={a.absolute_path}
                  type="button"
                  className={styles.item}
                  data-seen={a.opened ? '' : undefined}
                  data-off={openOff ? '' : undefined}
                  aria-label={`${a.name} v${a.version}`}
                  title={openOff ? `${a.path} │ ${openOff}` : tip(a)}
                  onClick={() => !openOff && onOpen(a.absolute_path)}
                  onPointerEnter={() => setHot(a.absolute_path)}
                  onPointerLeave={() => setHot(null)}
                  onFocus={() => setHot(a.absolute_path)}
                  onBlur={() => setHot(null)}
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
                  <ItemSlot icon={<KitGlyph name={/\.(csv|json|xlsx?)$/i.test(a.name) ? 'hubdata' : 'narrate'} size={28} />} version={`v${a.version}`} seen={a.opened} bad={a.validation?.ok === false} />
                </button>
              ))}
            </div>
            <span className={styles.nm} title={named ? tip(named) : undefined}>
              <b>{named ? named.name : t('artifacts.noFiles')}</b>
              {named && reverting[named.absolute_path] ? t('artifacts.reverting', { version: named.version - 1 }) : named ? t('artifacts.sub', { version: versionWord(named.version), seen: t(named.opened ? 'artifacts.seenYes' : 'artifacts.seenNo') }) : `${versionWord(d.version)} ${verdict(d)}`}
            </span>
          </>
        )}
      </div>
      <ContextMenu label={menu?.a.name ?? ''} items={menu ? items(menu.a) : []} at={menu} onClose={() => setMenu(null)} />
      <Dialog
        open={revert != null}
        danger
        title={t('artifacts.revert.title', { name: revert?.name ?? '', version: (revert?.version ?? 2) - 1 })}
        onClose={() => setRevert(null)}
        footer={
          <>
            <Btn variant="secondary" tail="close" kbd="esc" onClick={() => setRevert(null)}>
              {t('artifacts.revert.cancel')}
            </Btn>
            <Btn
              variant="danger"
              tail="undo"
              onClick={() => {
                if (revert) sendRevert(revert);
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
    </section>
  );
}
