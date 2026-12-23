import { Fragment, useEffect, useRef, type Ref } from 'react';
import { useTranslation } from 'react-i18next';
import { gameClips } from '../design/gameClips.generated';
import { keyText } from '../bridge/platformText';
import { Icon, isTyping, Menu, pageKeysOff, useGameClip, type MenuItem } from '../ui';
import { KitGlyph, RoundKey, type KitGlyphName } from '../ui/game';
import { usePageTop } from './headerSlot';
import { navigate, pageTitle, type PageId } from './nav';
import { usePlugins } from './plugins';
import { offReason, routeOff } from './switches';
import type { PageRoute } from './types';
import { hashQuery } from '../ui/pageQuery';
import styles from './CommandBar.module.css';

/** The tabs a page draws itself, under `data-page-tabs`, rather than in the bar. */
const PAGE_TABS = '[data-page-tabs] [role="tab"], [data-page-tabs] [data-tab]';

/** How a page's top is drawn, after its screen on the design board: the page's mark (// 任务) unless listed; a path bar
 *  (icon › 记忆 › level) on 记忆, 每日简报 and 信箱; on 角色, her name and the panel over her stage. */
const LOOK: Partial<Record<string, 'path' | 'stage'>> = { memory: 'path', overview: 'path', inbox: 'path', character: 'stage' };

/** The look of a page's top; on `stage` the page's own ground runs on under it. */
export const topLook = (id: string | undefined): 'mark' | 'path' | 'stage' => LOOK[id ?? ''] ?? 'mark';

/** The game's icon left of the title on the page's screen: 角色's dossier mark, 记忆's file mark, 每日简报's book and 信箱's letter on their paths. */
const GLYPH: Partial<Record<string, KitGlyphName>> = { character: 'charinfo_icon', memory: 'narrate', overview: 'adventurebook_icon', inbox: 'ui_main_menu_mail_btn' };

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
      label: pageTitle(r.id),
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

  // The selected tab stays in view: on a change of tab, of page and of the bar's width. An edge with more tabs past it fades wider.
  useEffect(() => {
    const plate = bar.current?.querySelector<HTMLElement>('[data-slot="tabs"]');
    if (!plate) return;
    const fade = () => {
      plate.toggleAttribute('data-more-l', plate.scrollLeft > 1);
      plate.toggleAttribute('data-more-r', plate.scrollLeft + plate.clientWidth < plate.scrollWidth - 1);
    };
    const show = () => {
      plate.querySelector('[role="tab"][aria-selected="true"], [data-tab][data-on]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      fade();
    };
    const mo = new MutationObserver(show);
    mo.observe(plate, { subtree: true, childList: true, attributes: true, attributeFilter: ['aria-selected', 'data-on'] });
    const ro = new ResizeObserver(show);
    ro.observe(plate);
    // A mouse wheel scrolls sideways; a native listener, as the tabs are portalled in from the page.
    const onWheel = (e: WheelEvent) => {
      if (e.deltaX === 0) plate.scrollLeft += e.deltaY;
    };
    plate.addEventListener('wheel', onWheel, { passive: true });
    plate.addEventListener('scroll', fade);
    return () => {
      mo.disconnect();
      ro.disconnect();
      plate.removeEventListener('wheel', onWheel);
      plate.removeEventListener('scroll', fade);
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
    <nav className={styles.top} aria-label={t('commandBar.nav')} data-look={look} data-theme={look === 'stage' ? 'light' : undefined}>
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
        <div className={styles.plate} ref={tabsRef} data-slot="tabs" data-guide="page-tabs" />
      </div>
      <div className={styles.right}>
        <div
          className={styles.slot}
          ref={rightRef}
          data-slot="status"
          onPointerEnter={(e) => {
            const slot = e.currentTarget, read = slot.firstElementChild;
            slot.title = read && read.scrollWidth > read.clientWidth ? (slot.textContent ?? '') : '';
          }}
        />
        <div className={styles.slot} ref={actionRef} data-slot="action" />
      </div>
    </nav>
  );
}
