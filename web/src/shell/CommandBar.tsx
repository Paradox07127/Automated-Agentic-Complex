import { useEffect, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../design/gameClips.generated';
import { keyText } from '../bridge/platformText';
import { openHelp } from '../features/help';
import { fxCalm, Icon, IconBtn, isTyping, Kbd, Menu, pageKeysOff, useGameClip, type MenuItem } from '../ui';
import { useDevMode } from './devMode';
import { navigate, pageTitle, type PageId } from './nav';
import { usePlugins } from './plugins';
import { routeOff } from './switches';
import type { PageRoute } from './types';
import styles from './CommandBar.module.css';
import more from './CommandBar.more.module.css';

/** Narrower than this, a cut status slot shows none of its readouts. */
const FOLD_BELOW = 64;

/** A switch CommandBar.module.css sets where the words run longer than the bar is sized for. */
const cssFlag = (el: Element, name: '--bar-reveal-neighbours' | '--bar-cut-folds-menu') => getComputedStyle(el).getPropertyValue(name).trim() === '1';

/** Scrolls the plate just enough that the selected cell and its block clear the plate's faded edges; with
 * --bar-reveal-neighbours, the cell after it and then the one before it come into view too where they fit. */
function reveal(on: HTMLElement | null) {
  const plate = on?.closest<HTMLElement>('[data-slot="tabs"]');
  if (!on || !plate || plate.scrollWidth <= plate.clientWidth) return;
  const pad = parseFloat(getComputedStyle(plate).paddingLeft) || 0;
  const p = plate.getBoundingClientRect();
  const lo = p.left + pad;
  const hi = p.right - pad;
  const t = on.getBoundingClientRect();
  let left = t.left;
  let right = t.right;
  if (cssFlag(plate, '--bar-reveal-neighbours')) {
    for (const n of [on.nextElementSibling, on.previousElementSibling]) {
      if (!n?.matches('[role="tab"], [data-tab]')) continue;
      const b = n.getBoundingClientRect();
      if (Math.max(right, b.right) - Math.min(left, b.left) > hi - lo) continue;
      left = Math.min(left, b.left);
      right = Math.max(right, b.right);
    }
  }
  if (left < lo) plate.scrollLeft -= lo - left;
  else if (right > hi) plate.scrollLeft += right - hi;
}

export interface CommandBarProps {
  routes: PageRoute[];
  activeId: string | undefined;
  /** The open page's name; the button that lists every page carries it. */
  title: string;
  sub?: string | null;
  /** Where the open page portals its own tabs (`PageHeaderSlot`'s `tabs`). */
  tabsRef: Ref<HTMLDivElement>;
  /** Where the open page portals its status readouts and its one primary action. */
  rightRef: Ref<HTMLDivElement>;
  actionRef: Ref<HTMLDivElement>;
}

/** MMD is a pane of 角色, listed after it. */
const MMD_ITEM: MenuItem = { kind: 'item', label: 'MMD', icon: 'radio', onSelect: () => navigate({ page: 'character', pane: 'mmd' }) };

/** The one top bar of every page but 主页: back to 主页 (esc), the page's name (it lists every page), the page's own tabs between Q and E, its readouts and action, then the 设置 gear. */
export function CommandBar({ routes, activeId, title, sub, tabsRef, rightRef, actionRef }: CommandBarProps) {
  const { t } = useTranslation(['shell', 'common']);
  const devMode = useDevMode();
  const plugins = usePlugins();
  const pages = routes.filter((r) => r.id !== 'home' && r.id !== 'onboarding' && r.nav !== false);
  const toItem = (r: PageRoute): MenuItem => ({
    kind: 'item',
    label: pageTitle(r),
    ...(r.icon ? { icon: r.icon } : {}),
    ...(r.hotkey ? { hint: keyText(r.hotkey) } : {}),
    ...(routeOff(r, plugins) ? { off: routeOff(r, plugins) } : {}),
    onSelect: () => navigate({ page: r.id as PageId }),
  });
  const user = pages.filter((r) => !r.devOnly).flatMap((r) => (r.id === 'character' ? [toItem(r), MMD_ITEM] : [toItem(r)]));
  const dev = devMode ? pages.filter((r) => r.devOnly) : [];
  const menuItems: MenuItem[] = [...user, ...(dev.length > 0 ? [{ kind: 'sep' as const }] : []), ...dev.map(toItem)];
  const home = () => navigate({ page: 'home' });
  // The bar drops in once when the window opens (snsBasicIn's tabs track), not on page switches.
  const bar = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.snsBasicIn, bar, { autoplay: true });

  // The selected tab is an icon; its name is written after the page's name.
  const [tabName, setTabName] = useState<string | null>(null);
  // Tabs hidden past either end of the plate: that end shows an arrow that scrolls a plate's width.
  const [hidden, setHidden] = useState({ prev: false, next: false });
  // Tabs that do not fit, or readouts folded away whole (or cut, with --bar-cut-folds-menu), fold the page menu to the page's
  // name; a resize or new tabs unfold it again.
  const [squeeze, setSqueeze] = useState(0);
  const [refits, setRefits] = useState(0);
  const [starved, setStarved] = useState(false);
  // Folded with the tabs in full, the room left over goes to the readouts rather than to centring the tabs.
  const [lean, setLean] = useState(false);
  useLayoutEffect(() => {
    const plate = bar.current?.querySelector<HTMLElement>('[data-slot="tabs"]');
    const over = !!plate && plate.scrollWidth > plate.clientWidth + 1;
    if (squeeze < 1 && (over || starved)) setSqueeze(squeeze + 1);
    else setLean(squeeze >= 1 && !over);
  }, [squeeze, refits, starved]);
  useEffect(() => {
    const host = bar.current;
    if (!host) return;
    const plate = host.querySelector<HTMLElement>('[data-slot="tabs"]');
    const refit = () => {
      setSqueeze(0);
      setRefits((n) => n + 1);
    };
    const ends = () => {
      if (!plate) return;
      const prev = plate.scrollLeft > 1;
      const next = plate.scrollLeft + plate.clientWidth < plate.scrollWidth - 1;
      setHidden((h) => (h.prev === prev && h.next === next ? h : { prev, next }));
      // Cells cut by the plate's ends carry data-clip; where the words run long the stylesheet hides them, not half a name.
      const pad = parseFloat(getComputedStyle(plate).paddingLeft) || 0;
      const p = plate.getBoundingClientRect();
      for (const c of plate.querySelectorAll<HTMLElement>('[role="tab"], [data-tab]')) {
        const b = c.getBoundingClientRect();
        const cut = (b.left < p.left + pad - 1 && b.right > p.left) || (b.right > p.right - pad + 1 && b.left < p.right);
        if (cut !== c.hasAttribute('data-clip')) c.toggleAttribute('data-clip', cut);
      }
    };
    const read = () => {
      const on = host.querySelector<HTMLElement>('[role="tab"][aria-selected="true"], [data-tab][data-on]');
      setTabName(on?.title || null);
      refit();
      reveal(on);
      ends();
    };
    read();
    const mo = new MutationObserver(read);
    mo.observe(host, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-selected', 'data-on'] });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(read);
    ro?.observe(host);
    // A wider window may leave the tabs as they are and still have room to unfold the menu.
    if (host.parentElement) ro?.observe(host.parentElement);
    // A mouse wheel scrolls tabs that do not fit sideways; a native listener, as the tabs are portalled in from the page.
    const onWheel = (e: WheelEvent) => {
      if (plate && e.deltaX === 0 && plate.scrollWidth > plate.clientWidth) plate.scrollLeft += e.deltaY;
    };
    plate?.addEventListener('wheel', onWheel, { passive: true });
    // Capture: a row portalled in may scroll itself, and scroll events do not bubble.
    plate?.addEventListener('scroll', ends, { capture: true, passive: true });
    return () => {
      mo.disconnect();
      ro?.disconnect();
      plate?.removeEventListener('wheel', onWheel);
      plate?.removeEventListener('scroll', ends, { capture: true });
    };
  }, []);
  const page = (dir: 1 | -1) => {
    const plate = bar.current?.querySelector<HTMLElement>('[data-slot="tabs"]');
    if (!plate) return;
    const pad = parseFloat(getComputedStyle(plate).paddingLeft) || 0;
    plate.scrollBy({ left: dir * (plate.clientWidth - 2 * pad), behavior: fxCalm() ? 'auto' : 'smooth' });
  };

  // Status readouts that do not fit drop their data-fold fields, highest first; still too wide, they end in …, or with no
  // room for a first field fold away. A cut slot carries the full text as its tooltip.
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const slot = nav.current?.querySelector<HTMLElement>('[data-slot="status"]');
    if (!slot) return;
    const over = () => slot.scrollWidth > slot.clientWidth + 1;
    const fit = () => {
      const fields = [...slot.querySelectorAll<HTMLElement>('[data-fold]')].sort((a, b) => Number(b.dataset.fold) - Number(a.dataset.fold));
      for (const f of fields) delete f.dataset.folded;
      delete slot.dataset.cut;
      setStarved(false);
      if (!over()) {
        slot.removeAttribute('title');
        return;
      }
      slot.title = slot.innerText.replace(/\s+/g, ' ').trim();
      for (const f of fields) {
        f.dataset.folded = '';
        if (!over()) return;
      }
      slot.dataset.cut = slot.clientWidth < FOLD_BELOW ? 'fold' : 'end';
      setStarved(slot.dataset.cut === 'fold' || cssFlag(slot, '--bar-cut-folds-menu'));
    };
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(fit);
    const watch = () => {
      ro?.observe(slot);
      for (const c of slot.children) ro?.observe(c);
      fit();
    };
    watch();
    const mo = new MutationObserver(watch);
    mo.observe(slot, { subtree: true, childList: true, characterData: true });
    return () => {
      mo.disconnect();
      ro?.disconnect();
    };
  }, []);

  // Q / E step through the open page's own tabs.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented) return;
      const k = e.key.toLowerCase();
      if (k !== 'q' && k !== 'e' && k !== 'escape') return;
      if (pageKeysOff(e) || isTyping(document.activeElement)) return;
      if (k === 'escape') {
        e.preventDefault();
        home();
        return;
      }
      // 设置's group cells are buttons with data-tab, selected by data-on.
      const tabs = [...(bar.current?.querySelectorAll<HTMLElement>('[role="tab"], [data-tab]') ?? [])];
      const idx = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true' || t.hasAttribute('data-on'));
      const next = tabs[(idx + (k === 'q' ? -1 : 1) + tabs.length) % tabs.length];
      if (idx < 0 || !next) return;
      e.preventDefault();
      next.click();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeId]);

  return (
    <nav ref={nav} className={styles.cmdbar} aria-label={t('commandBar.nav')} data-theme="dark" data-lean={lean || undefined}>
      <div className={styles.lead}>
        <button type="button" className={styles.back} onClick={home} aria-label={t('commandBar.home')} title={t('commandBar.home')}>
          <Icon name="chevl" size={16} />
          <span className={styles.backName}>{t('common:nav.home')}</span>
          <Kbd>esc</Kbd>
        </button>
        <div className={styles.tools}>
          <Menu look="bar" label={squeeze >= 1 ? title : [title, tabName ?? sub].filter(Boolean).join(' / ')} items={menuItems} />
        </div>
      </div>
      <div ref={bar} className={styles.tabs} data-g="tabs">
        <span className={`${styles.key} ${styles.keyQ}`} aria-hidden="true">
          <Kbd>Q</Kbd>
        </span>
        <button type="button" className={more.more} data-dir="prev" hidden={!hidden.prev} tabIndex={-1} aria-label={t('commandBar.scrollPrev')} title={t('commandBar.scrollPrev')} onClick={() => page(-1)}>
          <Icon name="chevl" size={16} />
        </button>
        <div className={styles.plate} ref={tabsRef} data-slot="tabs" data-guide="page-tabs" />
        <button type="button" className={more.more} data-dir="next" hidden={!hidden.next} tabIndex={-1} aria-label={t('commandBar.scrollNext')} title={t('commandBar.scrollNext')} onClick={() => page(1)}>
          <Icon name="chev" size={16} />
        </button>
        <span className={`${styles.key} ${styles.keyE}`} aria-hidden="true">
          <Kbd>E</Kbd>
        </span>
      </div>
      <div className={styles.right}>
        <div className={styles.slot} ref={rightRef} data-slot="status" />
        <div className={styles.slot} ref={actionRef} data-slot="action" />
        <span className={styles.gear}>
          <IconBtn icon="help" shape="round" label={t('commandBar.help')} onClick={openHelp} />
        </span>
        {activeId !== 'settings' && (
          <span className={styles.gear}>
            <IconBtn icon="settings" label={t('common:nav.settings')} shortcut={keyText('⌘,')} onClick={() => navigate({ page: 'settings' })} />
          </span>
        )}
      </div>
    </nav>
  );
}
