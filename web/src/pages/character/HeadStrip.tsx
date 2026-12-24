import { useEffect, useRef, useState, type Ref, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { CharacterEntry } from '../../bridge';
import { ImportRun } from '../../features/character/ImportRun';
import type { CharacterProfile } from '../../domain';
import { Btn, CharacterArt, ContextMenu, Icon, type MenuItem } from '../../ui';
import { HeadStrip as GameHeadStrip, headState, KitGlyph, RoundKey } from '../../ui/game';
import { useAway } from '../../ui/popup';
import type { ImportState } from '../../../../protocol/ui-bridge/motion.mts';
import styles from './HeadStrip.module.css';
import pop from './RosterPop.module.css';

export interface HeadStripProps {
  roster: CharacterEntry[];
  current: string;
  pending: string | null;
  offline: boolean;
  importing: boolean;
  onPick: (c: CharacterProfile) => void;
  listRef?: RefObject<HTMLDivElement | null>;
  onImport: () => void;
  onExport?: ((c: CharacterProfile) => void) | undefined;
  onRemove?: ((cs: CharacterProfile[]) => void) | undefined;
}

interface CharKeysProps extends Omit<HeadStripProps, 'listRef' | 'onImport' | 'onExport' | 'onRemove'> {
  onManage: () => void;
  run: ImportState | null;
  bare: boolean;
  onBare: (bare: boolean) => void;
  /** Opens 设定; undefined without a character. */
  onPersona?: (() => void) | undefined;
  name?: string | undefined;
  en?: string | undefined;
}

/** Why a package's export and uninstall wait now: a switch or an import; null while they can run. */
export function packBusy(p: Pick<HeadStripProps, 'pending' | 'importing'>, t: (key: 'heads.switching' | 'heads.importing') => string): string | null {
  return p.pending != null ? t('heads.switching') : p.importing ? t('heads.importing') : null;
}

export function HeadStrip(p: HeadStripProps) {
  const { t } = useTranslation('character');
  const g = useTranslation('game').t;
  const [menu, setMenu] = useState<{ id: string; at: { x: number; y: number } } | null>(null);
  const roster = p.roster.filter((c) => !c.damaged);
  const of = menu ? roster.find((c) => c.id === menu.id) : undefined;
  const busy = packBusy(p, t);
  const items = (c: CharacterEntry): MenuItem[] => {
    const h = headState(c, p, g);
    return [
      ...(h.on ? [] : [{ kind: 'item' as const, label: t('heads.switchTo', { name: c.name }), disabled: h.disabled, reason: h.title, onSelect: () => p.onPick(c) }]),
      ...(p.onExport && !c.origin ? [{ kind: 'item' as const, label: t('manage.export'), disabled: busy != null, reason: busy ?? undefined, onSelect: () => p.onExport?.(c) }] : []),
      ...(p.onRemove ? [{ kind: 'item' as const, label: t('manage.remove'), danger: true, disabled: busy != null, reason: busy ?? undefined, onSelect: () => p.onRemove?.([c]) }] : []),
    ];
  };
  return (
    <>
      <GameHeadStrip
        label={t('heads.label')}
        current={p.current}
        pending={p.pending}
        offline={p.offline}
        importing={p.importing}
        listRef={p.listRef}
        onPick={(id) => {
          const c = roster.find((r) => r.id === id);
          if (c) p.onPick(c);
        }}
        heads={roster.map((c) => ({ id: c.id, name: c.name, head: c.head, inUse: c.id === p.current }))}
        onMenu={p.onExport || p.onRemove ? (id, at) => setMenu({ id, at }) : undefined}
        add={{ label: t('heads.add'), onClick: p.onImport, disabled: busy != null, reason: busy ?? undefined }}
      />
      <ContextMenu label={of?.name ?? ''} items={of ? items(of) : []} at={of ? (menu?.at ?? null) : null} onClose={() => setMenu(null)} />
    </>
  );
}

export function CharKeys(p: CharKeysProps) {
  const { t } = useTranslation('character');
  const g = useTranslation('game').t;
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const gridKey = useRef<HTMLButtonElement>(null);
  const bareKey = useRef<HTMLButtonElement>(null);
  const wasBare = useRef(p.bare);
  useAway(open, () => setOpen(false), [boxRef], gridKey);
  useEffect(() => {
    if (wasBare.current !== p.bare) (p.bare ? boxRef.current?.querySelector('button') : bareKey.current)?.focus({ preventScroll: true });
    wasBare.current = p.bare;
    if (!p.bare) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return;
      e.preventDefault();
      p.onBare(false);
    };
    document.addEventListener('keydown', esc);
    return () => document.removeEventListener('keydown', esc);
  }, [p.bare, p.onBare]);
  if (p.bare)
    return (
      <div ref={boxRef} className={styles.keys} data-g="bottomMenu" data-char-keys="" data-bare="">
        <div className={styles.drag} data-window-drag="" aria-hidden="true" />
        <span className={styles.back}>
          <RoundKey kind="back" label={t('keys.showUi')} onClick={() => p.onBare(false)} />
        </span>
        {p.name && (
          <span className={styles.her}>
            <b>{p.name}</b>
            {p.en && <small>{p.en}</small>}
          </span>
        )}
      </div>
    );
  return (
    <>
      {p.onPersona && (
        <button type="button" className={styles.file} data-g="bottomMenu" data-stub="PersonaKey" onClick={p.onPersona}>
          <span className={styles.light} aria-hidden="true" />
          <KitGlyph name="icon_profile_record_2" size={24} />
          <span className={styles.fileName}>{t('persona.title')}</span>
        </button>
      )}
      <div ref={boxRef} className={styles.keys} data-g="bottomMenu" data-char-keys="">
        <CornerKey ref={gridKey} kind="list" label={t('manage.all')} expanded={open} onClick={() => setOpen((v) => !v)} data-guide="char-manage" />
        <span className={styles.pv}>
          <CornerKey ref={bareKey} kind="preview" label={t('keys.hideUi')} onClick={() => (setOpen(false), p.onBare(true))} />
        </span>
        <span className={styles.hint}>{t('keys.camera')}</span>
        {open && (
          <div className={pop.pop} role="dialog" aria-label={t('manage.all')} data-theme="dark">
            <div className={pop.hd}>
              <span>{t('manage.all')}</span>
              <i aria-hidden="true" />
              <Btn variant="secondary" size="sm" onClick={() => (setOpen(false), p.onManage())} data-guide="char-manage-open">
                {t('keys.manageShort')}
              </Btn>
            </div>
            <nav className={pop.grid} aria-label={t('manage.all')}>
              {p.roster.map((c) => {
                const h = headState(c, p, g);
                return (
                  <button
                    key={c.id}
                    type="button"
                    className={pop.card}
                    aria-current={h.on ? 'true' : undefined}
                    data-target={p.pending === c.id || undefined}
                    disabled={h.disabled}
                    title={h.title}
                    onClick={() => (setOpen(false), !h.on && p.onPick(c))}
                  >
                    <span className={pop.art} aria-hidden="true">
                      {c.damaged ? <Icon name="warn" size={24} /> : <CharacterArt src={c.head} name={c.name} kind="head" shape="square" w={84} h={84} />}
                    </span>
                    <span className={pop.name}>{c.name}</span>
                  </button>
                );
              })}
            </nav>
          </div>
        )}
        {p.run && (
          <div className={styles.run}>
            <ImportRun state={p.run} />
          </div>
        )}
      </div>
    </>
  );
}

function CornerKey({ kind, label, onClick, expanded, ref, ...rest }: {
  kind: 'list' | 'preview';
  label: string;
  onClick: () => void;
  expanded?: boolean;
  ref: Ref<HTMLButtonElement>;
  'data-guide'?: string;
}) {
  return (
    <button
      ref={ref}
      type="button"
      className={styles.corner}
      data-kind={kind}
      data-stub="CornerKey"
      aria-label={label}
      title={label}
      aria-haspopup={expanded === undefined ? undefined : 'dialog'}
      aria-expanded={expanded}
      onClick={onClick}
      {...rest}
    >
      {kind === 'list' && <span className={styles.face} aria-hidden="true" />}
      <span className={styles.light} aria-hidden="true" />
      <span className={styles.ic} aria-hidden="true">
        {kind === 'list' ? <KitGlyph name="icon_fulllist" size={15} /> : <KitGlyph name="tab_secmenu_icon_01" size={26} />}
      </span>
    </button>
  );
}
