import { useEffect, useRef, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { CharacterEntry } from '../../bridge';
import { ImportRun } from '../../features/character/ImportRun';
import type { CharacterProfile } from '../../domain';
import { Btn, CharacterArt, ContextMenu, Icon, type MenuItem } from '../../ui';
import { CornerKey, HeadStrip as GameHeadStrip, RoundKey } from '../../ui/game';
import type { ImportState } from '../../../../protocol/ui-bridge/motion.mts';
import styles from './HeadStrip.module.css';
import pop from './RosterPop.module.css';

export interface HeadStripProps {
  roster: CharacterEntry[];
  current: string;
  /** Target of a switch in progress. */
  pending: string | null;
  offline: boolean;
  importing: boolean;
  /** The roster is being read again: no import, export or remove. */
  rereading?: boolean;
  onPick: (c: CharacterProfile) => void;
  /** The heads, for charListIn. */
  listRef?: RefObject<HTMLDivElement | null>;
  /** The add slot at the row's end: the import. */
  onImport?: (() => void) | undefined;
  /** 导出 in a head's right-click menu. */
  onExport?: ((c: CharacterProfile) => void) | undefined;
  /** 卸载… in a head's right-click menu. */
  onRemove?: ((cs: CharacterProfile[]) => void) | undefined;
}

interface CharKeysProps extends Omit<HeadStripProps, 'listRef' | 'onImport' | 'onExport' | 'onRemove'> {
  /** Opens 角色管理. */
  onManage: () => void;
  /** A character package import running now. */
  run?: ImportState | null;
  bare: boolean;
  /** 只看模型. */
  onBare: (bare: boolean) => void;
  /** Her name and Latin name, lower left while only she is shown. */
  name?: string | undefined;
  en?: string | undefined;
}

/** Whether a head can be picked now and what its tooltip says: no switch while one runs, an import runs or she is not running. */
export function headState(c: CharacterEntry, p: Omit<HeadStripProps, 'listRef'>, t: TFunction<'character'>) {
  const on = c.id === p.current;
  const choosing = p.current === '';
  return {
    on,
    disabled: c.damaged === true || p.pending != null || (((p.offline && !choosing) || p.importing) && !on),
    title: c.damaged ? t('heads.damaged') : p.pending != null ? t('heads.switching') : on ? t('heads.current', { name: c.name })
      : p.offline && !choosing ? t('shared.notRunning') : p.importing ? t('heads.importing') : t('heads.switchTo', { name: c.name }),
  };
}

/** Why a package's export and uninstall wait now: a switch, an import or the roster read again; null while they can run. */
export function packBusy(p: Pick<HeadStripProps, 'pending' | 'importing' | 'rereading'>, t: (key: 'heads.switching' | 'heads.importing' | 'page.rereading') => string): string | null {
  return p.pending != null ? t('heads.switching') : p.importing ? t('heads.importing') : p.rereading ? t('page.rereading') : null;
}

/** 顶栏中间一排头像（每页都有）：点头像直接换人；在桌面上的那位挂编队标；切换中、导入中、角色未运行时不能换人；右键一位是切换、导出、卸载（自己模型做的角色不能导出）；末尾「+」是导入。损坏的包不在这一排，只在「全部角色」和角色管理里。 */
export function HeadStrip(p: HeadStripProps) {
  const { t } = useTranslation('character');
  const [menu, setMenu] = useState<{ id: string; at: { x: number; y: number } } | null>(null);
  const roster = p.roster.filter((c) => !c.damaged);
  const of = menu ? roster.find((c) => c.id === menu.id) : undefined;
  const busy = packBusy(p, t);
  const items = (c: CharacterEntry): MenuItem[] => {
    const h = headState(c, p, t);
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
        heads={roster.map((c) => ({ id: c.id, name: c.name, head: c.head, inUse: c.id === p.current, title: headState(c, p, t).title }))}
        {...(p.onExport || p.onRemove ? { onMenu: (id: string, at: { x: number; y: number }) => setMenu({ id, at }) } : {})}
        {...(p.onImport ? { add: { label: t('heads.add'), onClick: p.onImport, disabled: busy != null, reason: busy ?? undefined } } : {})}
      />
      <ContextMenu label={of?.name ?? ''} items={of ? items(of) : []} at={of ? (menu?.at ?? null) : null} onClose={() => setMenu(null)} />
    </>
  );
}

/** 总览左下两个键（游戏原件）：三角「全部角色」（向上弹出头像矩阵，点头像换人，标题行「管理」打开角色管理页）和放大镜「隐藏界面」（只留她和舞台，镜头回正面），旁边一行怎么转镜头。只看她时左上一个返回圆键、左下她的名字，Esc 也回来。 */
export function CharKeys(p: CharKeysProps) {
  const { t } = useTranslation('character');
  const [open, setOpen] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const gridKey = useRef<HTMLButtonElement>(null);
  const bareKey = useRef<HTMLButtonElement>(null);
  const wasBare = useRef(p.bare);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !boxRef.current?.contains(e.target as Node) && setOpen(false);
    // Taken here, so the shell's Esc does not also go home.
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      setOpen(false);
      gridKey.current?.focus({ preventScroll: true });
    };
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);
  useEffect(() => {
    // The key that was pressed is gone: focus goes to the key that undoes it.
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
              const h = headState(c, p, t);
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
                    {c.damaged ? <Icon name="warn" size={24} /> : <CharacterArt src={c.head} name={c.name} kind="head" w={84} h={84} />}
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
  );
}
