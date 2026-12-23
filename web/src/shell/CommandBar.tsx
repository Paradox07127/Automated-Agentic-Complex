import { Fragment, useEffect, useLayoutEffect, useRef, useState, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../design/gameClips.generated';
import { keyText } from '../bridge/platformText';
import { fxCalm, Icon, isTyping, Menu, pageKeysOff, useGameClip, type MenuItem } from '../ui';
import { KitGlyph, RoundKey, type KitGlyphName } from '../ui/game';
import { usePageTop } from './headerSlot';
import { navigate, pageTitle, type PageId } from './nav';
import { usePlugins } from './plugins';
import { offReason, routeOff } from './switches';
import type { PageRoute } from './types';
import { hashQuery } from '../ui/pageQuery';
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

/** The tabs a page draws itself, under `data-page-tabs`, rather than in the bar. */
const PAGE_TABS = '[data-page-tabs] [role="tab"], [data-page-tabs] [data-tab]';

/** How a page's top is drawn, after its screen on the design board: the page's mark (// 任务) unless listed; a path bar
 *  (icon › 记忆 › level) on 记忆, 每日简报 and 信箱; on 角色, her name and the panel over her stage. */
const LOOK: Partial<Record<string, 'path' | 'stage'>> = { memory: 'path', overview: 'path', inbox: 'path', character: 'stage' };

/** The look of a page's top; on `stage` the page's own ground runs on under it. */
export const topLook = (id: string | undefined): 'mark' | 'path' | 'stage' => LOOK[id ?? ''] ?? 'mark';

/** The game's icon left of the title on the page's screen: 角色's dossier mark, 记忆's file mark, 每日简报's book and 信箱's letter on their paths. */
const GLYPH: Partial<Record<string, KitGlyphName>> = { character: 'charinfo_icon', memory: 'narrate', overview: 'adventurebook_icon', inbox: 'ui_main_menu_mail_btn' };

/** Pages use the unified Home notice / ⌘K / character-guided Codex instead of per-page `?` buttons. */

/** The pages the page list says a line about, and its search row. */
type UseId = 'search' | 'home' | 'overview' | 'character' | 'dance' | 'chat' | 'memory' | 'tasks' | 'features' | 'inbox' | 'settings' | 'diag';

export interface CommandBarProps {
  routes: PageRoute[];
  activeId: string | undefined;
  /** The open page's name; the button that lists every page carries it. */
  title: string;
  /** Where the open page portals its own tabs (`PageHeaderSlot`'s `tabs`). */
  tabsRef: Ref<HTMLDivElement>;
  /** Where the open page portals its status readouts and its one primary action. */
  rightRef: Ref<HTMLDivElement>;
  actionRef: Ref<HTMLDivElement>;
  /** Opens the ⌘K palette: the page list's search row. */
  onSearch: () => void;
}

/** The top of every page but 主页, laid over the page's own ground: the round back key up a level (Esc too), the title
 *  (it lists every page), the page's own tabs (Q / E), then only the page's own tools: its readouts and action. */
export function CommandBar({ routes, activeId, title, tabsRef, rightRef, actionRef, onSearch }: CommandBarProps) {
  const { t } = useTranslation(['shell', 'common']);
  const plugins = usePlugins();
  const route = (id: string) => routes.find((r) => r.id === id);
  const pages = routes.filter((r) => r.id !== 'home' && r.id !== 'onboarding' && r.id !== 'settings' && r.nav !== false);
  // The layout renders the bar again on every route change, so the hash read here is the pane open now.
  const onDance = activeId === 'character' && hashQuery().get('pane') === 'mmd';
  // Each row as on 主页's key, with a line of what the page is for; a page whose plug-in is off says which switch opens it.
  const toItem = (r: PageRoute): MenuItem => {
    const off = routeOff(r, plugins);
    return {
      kind: 'item',
      label: pageTitle(r),
      ...(r.icon ? { icon: r.icon } : {}),
      desc: t(`commandBar.use.${r.id as UseId}`),
      ...(off ? { off } : {}),
      ...(r.id === activeId && !onDance ? { current: true } : {}),
      onSelect: () => navigate({ page: r.id as PageId }),
    };
  };
  // 舞蹈 is a pane of 角色, listed after it; while its plug-in is off it opens the pane, which says so.
  const dance: MenuItem = { kind: 'item', label: t('common:nav.dance'), icon: 'radio', desc: t('commandBar.use.dance'), ...(plugins.dance ? {} : { off: offReason('dance') }), ...(onDance ? { current: true } : {}), onSelect: () => navigate({ page: 'character', pane: 'mmd' }) };
  const search: MenuItem = { kind: 'item', label: t('commandBar.searchAll'), icon: 'search', desc: t('commandBar.use.search'), hint: keyText('⌘K'), onSelect: onSearch };
  const home = route('home');
  const settings = route('settings');
  const user = pages.filter((r) => !r.devOnly).flatMap((r) => (r.id === 'character' ? [toItem(r), dance] : [toItem(r)]));
  const dev = pages.filter((r) => r.devOnly);
  const menuItems: MenuItem[] = [
    search,
    { kind: 'sep' },
    ...(home ? [toItem(home), { kind: 'sep' as const }] : []),
    ...user,
    ...(settings ? [toItem(settings)] : []),
    ...(dev.length > 0 ? [{ kind: 'sep' as const }] : []),
    ...dev.map(toItem),
  ];
  const icon = route(activeId ?? '')?.icon;
  const glyph = GLYPH[activeId ?? ''];
  const look = topLook(activeId);
  const pageTop = usePageTop();
  const levels = pageTop.title ?? [title];
  // A page sits one level under 主页 unless it put a level of its own above where it is now.
  const above = pageTop.up;
  const up = () => (above === 'none' ? undefined : above ? above.go() : navigate({ page: 'home' }));
  const upRef = useRef(up);
  upRef.current = up;
  // The bar drops in once when the window opens (snsBasicIn's tabs track), not on page switches.
  const bar = useRef<HTMLDivElement>(null);
  useGameClip(gameClips.snsBasicIn, bar, { autoplay: true });

  // Tabs hidden past either end of the plate: that end shows an arrow that scrolls a plate's width.
  const [hidden, setHidden] = useState({ prev: false, next: false });
  // Readouts folded away whole (or cut, with --bar-cut-folds-menu) are starved; a resize or new tabs measure again.
  const [refits, setRefits] = useState(0);
  const [starved, setStarved] = useState(false);
  // Starved readouts with the tabs in full: the room left over goes to the readouts rather than to centring the tabs.
  // It holds until the next refit, as the room it gives would end the starving and so the lean itself.
  const [lean, setLean] = useState(false);
  const leanAt = useRef<number | null>(null);
  useLayoutEffect(() => {
    const plate = bar.current?.querySelector<HTMLElement>('[data-slot="tabs"]');
    const over = !!plate && plate.scrollWidth > plate.clientWidth + 1;
    if (starved && !over) leanAt.current = refits;
    setLean(!over && leanAt.current === refits);
  }, [refits, starved]);
  useEffect(() => {
    const host = bar.current;
    if (!host) return;
    const plate = host.querySelector<HTMLElement>('[data-slot="tabs"]');
    const refit = () => setRefits((n) => n + 1);
    const [prevKey, nextKey] = host.querySelectorAll<HTMLElement>('[data-dir]');
    // A transform moves neither the plate's width nor its scroll, so moving an arrow never calls ends() again.
    const slide = (key: HTMLElement | undefined, x: number) => {
      const to = x ? `translateX(${x}px)` : '';
      if (key && key.style.transform !== to) key.style.transform = to;
    };
    const ends = () => {
      if (!plate) return;
      const prev = plate.scrollLeft > 1;
      const next = plate.scrollLeft + plate.clientWidth < plate.scrollWidth - 1;
      setHidden((h) => (h.prev === prev && h.next === next ? h : { prev, next }));
      // Cells cut by the plate's ends carry data-clip; where the words run long the stylesheet hides them, not half a name.
      const pad = parseFloat(getComputedStyle(plate).paddingLeft) || 0;
      const p = plate.getBoundingClientRect();
      // The room a hidden cut cell leaves blank past the arrow at its end: the arrow moves in over it.
      const arrow = (prevKey && parseFloat(getComputedStyle(prevKey).width)) || 0;
      let left = 0;
      let right = 0;
      for (const c of plate.querySelectorAll<HTMLElement>('[role="tab"], [data-tab]')) {
        const b = c.getBoundingClientRect();
        const atLeft = b.left < p.left + pad - 1 && b.right > p.left;
        const cut = atLeft || (b.right > p.right - pad + 1 && b.left < p.right);
        if (cut !== c.hasAttribute('data-clip')) c.toggleAttribute('data-clip', cut);
        if (!cut || getComputedStyle(c).visibility !== 'hidden') continue;
        if (atLeft) left = Math.max(left, b.right - p.left - arrow);
        else right = Math.max(right, p.right - arrow - b.left);
      }
      // Whole pixels: the style reads back as written, so an unchanged place is not written again.
      left = Math.round(left);
      right = Math.round(right);
      slide(prevKey, left);
      slide(nextKey, -right);
      // The band under the cells stops at the moved arrows; a clip, like the transform, lays nothing out again.
      const clip = left || right ? `inset(0px ${right}px 0px ${left}px)` : '';
      if (plate.style.clipPath !== clip) plate.style.clipPath = clip;
    };
    const read = () => {
      const on = host.querySelector<HTMLElement>('[role="tab"][aria-selected="true"], [data-tab][data-on]');
      refit();
      reveal(on);
      ends();
    };
    read();
    const mo = new MutationObserver(read);
    mo.observe(host, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-selected', 'data-on'] });
    const ro = new ResizeObserver(read);
    ro.observe(host);
    // A wider window may leave the tabs as they are and still have room to unfold the menu.
    if (host.parentElement) ro.observe(host.parentElement);
    // A mouse wheel scrolls tabs that do not fit sideways; a native listener, as the tabs are portalled in from the page.
    const onWheel = (e: WheelEvent) => {
      if (plate && e.deltaX === 0 && plate.scrollWidth > plate.clientWidth) plate.scrollLeft += e.deltaY;
    };
    plate?.addEventListener('wheel', onWheel, { passive: true });
    // Capture: a row portalled in may scroll itself, and scroll events do not bubble.
    plate?.addEventListener('scroll', ends, { capture: true, passive: true });
    return () => {
      mo.disconnect();
      ro.disconnect();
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
    const over = () => slot.scrollWidth > slot.clientWidth;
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
    const ro = new ResizeObserver(fit);
    const watch = () => {
      ro.observe(slot);
      for (const c of slot.children) ro.observe(c);
      fit();
    };
    watch();
    // New words that change a readout's width reach `ro`; only a cut slot's title, which holds the words, needs them at once.
    const mo = new MutationObserver((records) => {
      if (slot.hasAttribute('title') || records.some((r) => r.type === 'childList')) watch();
    });
    mo.observe(slot, { subtree: true, childList: true, characterData: true });
    return () => {
      mo.disconnect();
      ro.disconnect();
    };
  }, []);

  // Q / E step through the open page's own tabs: those in the bar, else those it draws itself. Esc goes up a level.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || e.defaultPrevented) return;
      const k = e.key.toLowerCase();
      if (k !== 'q' && k !== 'e' && k !== 'escape') return;
      if (pageKeysOff(e) || isTyping(document.activeElement)) return;
      if (k === 'escape') {
        e.preventDefault();
        upRef.current();
        return;
      }
      // 设置's group cells are buttons with data-tab, selected by data-on.
      const inBar = [...(bar.current?.querySelectorAll<HTMLElement>('[role="tab"], [data-tab]') ?? [])];
      const tabs = inBar.length > 0 ? inBar : [...document.querySelectorAll<HTMLElement>(PAGE_TABS)];
      const idx = tabs.findIndex((t) => t.getAttribute('aria-selected') === 'true' || t.hasAttribute('data-on'));
      const to = idx + (k === 'q' ? -1 : 1);
      // Steps stop at either end: Q on the first step is not a jump to the last.
      const next = tabs[tabs[0]?.closest('[data-variant="steps"]') ? to : (to + tabs.length) % tabs.length];
      if (idx < 0 || !next) return;
      e.preventDefault();
      next.click();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [activeId]);

  // 首次设置 is its own window: its title names it and lists no pages.
  const menu = activeId === 'onboarding' ? <b className={styles.name}>{levels[0] ?? title}</b> : <Menu look="bar" label={levels[0] ?? title} items={menuItems} />;
  const lower = levels.slice(1);
  return (
    // The stage under 角色 is the same light room in either theme.
    <nav ref={nav} className={styles.top} aria-label={t('commandBar.nav')} data-look={look} data-theme={look === 'stage' ? 'light' : undefined} data-lean={lean || undefined}>
      <div className={styles.lead}>
        {above !== 'none' && <RoundKey kind="back" label={above ? t('commandBar.up', { to: above.label }) : t('commandBar.home')} onClick={up} {...(look === 'path' ? { size: 32 as const } : {})} />}
        {look === 'path' ? (
          <div className={styles.path}>
            {glyph ? <KitGlyph name={glyph} size={16} /> : icon && <Icon name={icon} size={16} />}
            <em aria-hidden="true">›</em>
            <span className={styles.title}>{menu}</span>
            {lower.map((l, i) => (
              <Fragment key={i}>
                <em aria-hidden="true">›</em>
                {l}
              </Fragment>
            ))}
          </div>
        ) : (
          <div className={styles.title}>
            {look === 'stage' && glyph && <KitGlyph name={glyph} size={38} />}
            {look === 'mark' && <KitGlyph name="deco_assembly07" size={32} height={8} />}
            {menu}
            {lower.map((l, i) => (
              <span key={i} className={styles.level}>
                {` / ${l}`}
              </span>
            ))}
          </div>
        )}
      </div>
      <div ref={bar} className={styles.tabs} data-g="tabs">
        <button type="button" className={more.more} data-dir="prev" hidden={!hidden.prev} tabIndex={-1} aria-label={t('commandBar.scrollPrev')} title={t('commandBar.scrollPrev')} onClick={() => page(-1)}>
          <Icon name="chevl" size={16} />
        </button>
        <div className={styles.plate} ref={tabsRef} data-slot="tabs" data-guide="page-tabs" />
        <button type="button" className={more.more} data-dir="next" hidden={!hidden.next} tabIndex={-1} aria-label={t('commandBar.scrollNext')} title={t('commandBar.scrollNext')} onClick={() => page(1)}>
          <Icon name="chev" size={16} />
        </button>
      </div>
      <div className={styles.right}>
        <div className={styles.slot} ref={rightRef} data-slot="status" />
        <div className={styles.slot} ref={actionRef} data-slot="action" />
      </div>
    </nav>
  );
}
