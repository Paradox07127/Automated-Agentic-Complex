// The 公告 window: notices, the manual and what to do about errors, over the page the user is on.
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { noticeMail, useCodex, useReleaseMail } from '../../data/releaseMail';
import { gameClips } from '../../design/gameClips.generated';
import { fillKeys } from '../../guide/engine';
import { useSavedSettings } from '../../data/settings';
import { navigate } from '../../shell/nav';
import { Empty, Icon, isTyping, OverlayPortal, scrimPress, SearchField, useExitFade, useGameClip, useOverlayFocus, type IconName } from '../../ui';
import { CloseKey, Diamond } from '../../ui/game';
import { BUILTIN_ENTRIES, codexEntry } from '../codex/data';
import type { CodexNotice, CodexOpenDetail, CodexTab } from '../codex/types';
import styles from './HelpPanel.module.css';
import { EntryPaper, ManualList, TROUBLE } from './ManualTab';
import { NoticeList, NoticePaper } from './NoticeTab';
import { OPEN_HELP, openWeb } from './open';
import type { HelpActions } from './parts';
import { errorId, ErrorPaper, recentErrors, TroubleList, type TroubleGroup } from './TroubleTab';

const TABS: readonly CodexTab[] = ['notice', 'manual', 'trouble'];
const TAB_ICON = { notice: 'bell', manual: 'g-memory', trouble: 'warn' } as const satisfies Record<CodexTab, IconName>;

/** Where the window stands; kept while it is closed. A group left out is the one of the article shown, null is none. */
interface Place {
  tab: CodexTab;
  notice?: string;
  entry?: string;
  group?: string | null;
  query: string;
  /** A manual entry's id, or an error's (errorId). */
  problem?: string;
  problemGroup?: TroubleGroup | null;
}

/** `prev` moved to what `openHelp` asked for. */
function placeFor(prev: Place, { tab, noticeId, entryId }: CodexOpenDetail): Place {
  const next = { ...prev, query: '' };
  if (entryId) {
    return codexEntry(entryId)?.group === TROUBLE
      ? { ...next, tab: 'trouble', problem: entryId, problemGroup: undefined }
      : { ...next, tab: 'manual', entry: entryId, group: undefined };
  }
  return { ...next, tab: TABS.find((x) => x === tab) ?? prev.tab, notice: noticeId ?? prev.notice };
}

/** Mounted by the first `openHelp`, whose detail it opens on; it takes the later ones itself. */
export function HelpPanel({ page, initialDetail }: { page: string | undefined; initialDetail: CodexOpenDetail }) {
  const { notices, sync } = useCodex();
  const [open, setOpen] = useState(true);
  const [place, setPlace] = useState<Place>(() => placeFor({ tab: 'notice', query: '' }, initialDetail));

  useEffect(() => {
    const onOpen = (ev: Event) => {
      setPlace((p) => placeFor(p, (ev as CustomEvent<CodexOpenDetail | undefined>).detail ?? {}));
      setOpen(true);
    };
    window.addEventListener(OPEN_HELP, onOpen);
    return () => window.removeEventListener(OPEN_HELP, onOpen);
  }, []);

  const [stale, setStale] = useState<Stale | null>(null);
  useEffect(() => {
    // Offline or refused, the texts at hand stay, and 公告 says so.
    if (open) void sync().then(({ ok, offline }) => setStale(ok ? null : offline ? 'offline' : 'site'), () => setStale('agentd'));
  }, [open, sync]);

  if (!open) return null;
  return (
    <OverlayPortal>
      <HelpWindow page={page} notices={notices} place={place} stale={stale} onPlace={(to) => setPlace((p) => ({ ...p, ...to }))} onClose={() => setOpen(false)} />
    </OverlayPortal>
  );
}

/** Why the last sync left the notices as they were saved. */
type Stale = 'offline' | 'site' | 'agentd';

interface HelpWindowProps {
  page: string | undefined;
  notices: readonly CodexNotice[];
  place: Place;
  stale: Stale | null;
  onPlace: (to: Partial<Place>) => void;
  onClose: () => void;
}

function HelpWindow({ page, notices, place, stale, onPlace, onClose }: HelpWindowProps) {
  const { t } = useTranslation(['features', 'common', 'guide']);
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const trap = useOverlayFocus(panel, onClose);
  useGameClip(gameClips.popupIn, root, { autoplay: true });
  useExitFade(root, gameClips.popupOut);

  const saved = useSavedSettings().data ?? {};
  const { read, markRead } = useReleaseMail();
  const errQ = useQuery({ queryKey: ['diag', 'errors'], queryFn: () => getBridge().logs.errors() });
  const errors = errQ.data ? recentErrors(errQ.data.records) : [];

  const { tab } = place;
  const notice = notices.find((n) => n.id === place.notice) ?? notices[0];
  // A search on 使用手册 finds 排障's articles too, and opens them there.
  const entry = codexEntry(place.entry ?? '') ?? BUILTIN_ENTRIES[0];
  const common = BUILTIN_ENTRIES.filter((e) => e.group === TROUBLE);
  const chosen = common.find((e) => e.id === place.problem);
  const error = chosen ? undefined : (errors.find((r) => errorId(r) === place.problem) ?? errors[0]);
  // While the records are on their way neither shows, so the paper does not change under the reader.
  const problem = chosen ?? (error || errQ.isPending ? undefined : common[0]);
  const trouble = error ? errorId(error) : problem?.id;

  const article = tab === 'notice' ? notice?.id : tab === 'manual' ? entry?.id : trouble;

  // Focus starts on the article shown; after a change of tab it stays on the tabs, or goes to the article when its row went away.
  // Another article on the same tab takes it when the control that had it went with the old paper.
  const shown = useRef(tab);
  const focusArticle = () => (list.current?.querySelector<HTMLElement>('[aria-current]') ?? panel.current)?.focus();
  useEffect(focusArticle, []);
  useEffect(() => {
    if (shown.current === tab) {
      if (!panel.current?.contains(document.activeElement)) focusArticle();
      return;
    }
    shown.current = tab;
    if (document.activeElement?.getAttribute('role') === 'tab') panel.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus();
    else if (!list.current?.parentElement?.contains(document.activeElement)) focusArticle();
  }, [tab, article]);

  const goTab = (to: CodexTab) => onPlace({ tab: to, query: '' });

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    trap(e);
    if (e.defaultPrevented || e.nativeEvent.isComposing || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
    const typing = isTyping(e.target);
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !typing) {
      const to = TABS[TABS.indexOf(tab) + (e.key === 'ArrowRight' ? 1 : -1)];
      if (!to) return;
      e.preventDefault();
      goTab(to);
    } else if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && !(e.target as Element).closest('[data-scroll]')) {
      const strips = [...(list.current?.querySelectorAll<HTMLElement>('[data-strip]') ?? [])];
      const to = strips[strips.findIndex((s) => s.hasAttribute('aria-current')) + (e.key === 'ArrowDown' ? 1 : -1)];
      e.preventDefault();
      if (!to) return;
      to.click();
      if (typing) to.scrollIntoView({ block: 'nearest' });
      else to.focus();
    }
  };

  const leave: HelpActions['leave'] = (then) => {
    onClose();
    then();
  };
  const actions: HelpActions = {
    leave,
    isEntry: (id) => codexEntry(id) != null,
    onEntry: (id) => onPlace(placeFor(place, { entryId: id })),
    onApp: (target) => leave(() => navigate(target)),
    onWeb: openWeb,
    keyLabel: (id) => {
      const text = fillKeys(`{key:${id}}`, saved);
      return text === t('guide:key') ? t('help.keys.none') : text;
    },
  };

  return (
    <div ref={root} className={styles.scrim} data-g="popup">
      <span className={styles.veil} data-g="blur" data-part="veil" aria-hidden="true" onMouseDown={scrimPress(onClose)} />
      <div ref={panel} className={styles.window} role="dialog" aria-modal="true" aria-label={t('help.title')} tabIndex={-1} data-g="body" onKeyDown={onKey}>
        <header className={styles.head} data-part="head">
          <i className={styles.contour} />
          <i className={styles.pixels} />
          <i className={styles.latin} aria-hidden="true">
            {'// AGENTIC COMPLEX'}
          </i>
          <div className={styles.tabs} role="tablist" aria-label={t('help.tabsLabel')}>
            {TABS.map((id) => (
              <button key={id} type="button" role="tab" className={styles.tab} aria-selected={id === tab} data-tab={id} onClick={() => goTab(id)}>
                <span className={styles.icon} aria-hidden="true">
                  <Icon name={TAB_ICON[id]} size={id === tab ? 24 : 20} />
                </span>
                <span>{t(`help.tabs.${id}`)}</span>
                {id === 'trouble' && errors.length > 0 && (
                  <em role="img" aria-label={t('help.errorCount', { count: errors.length })}>
                    {errors.length}
                  </em>
                )}
                {id === 'notice' && notices.some((n) => !read.has(noticeMail(n))) && (
                  <span className={styles.dot} role="img" aria-label={t('help.unread')}>
                    <Diamond size={9} />
                  </span>
                )}
              </button>
            ))}
          </div>
          <span className={styles.close}>
            <CloseKey box={{ width: 48, height: 48 }} label={t('common:actions.close')} onClick={onClose} />
          </span>
        </header>
        <div className={styles.main}>
          <div key={tab} ref={list} className={styles.column}>
            {tab === 'manual' && (
              <div className={styles.search}>
                <SearchField value={place.query} label={t('help.search')} placeholder={t('help.search')} onChange={(query) => onPlace({ query })} />
              </div>
            )}
            <div className={styles.list} data-tab={tab}>
              {tab === 'notice' && <NoticeList notices={notices} current={notice} read={read} onPick={(id) => onPlace({ notice: id })} />}
              {tab === 'notice' && stale && <Empty inline title={t(`help.stale.${stale}`)} />}
              {tab === 'manual' && (
                <ManualList
                  current={entry?.id}
                  group={place.group === undefined ? entry?.group : place.group}
                  query={place.query}
                  onGroup={(group) => onPlace({ group })}
                  onPick={(id) => onPlace({ entry: id, group: place.query ? undefined : place.group })}
                />
              )}
              {tab === 'trouble' && (
                <TroubleList
                  errors={errors}
                  none={errQ.isError ? 'errorsUnread' : errQ.data && errors.length === 0 ? 'noErrors' : undefined}
                  common={common}
                  current={trouble}
                  group={place.problemGroup === undefined ? (problem ? 'common' : 'recent') : place.problemGroup}
                  onGroup={(problemGroup) => onPlace({ problemGroup })}
                  onPick={(id) => onPlace({ problem: id })}
                />
              )}
            </div>
          </div>
          <div className={styles.paper}>
            {tab === 'notice' && notice && <NoticePaper key={notice.id} current={notice} markRead={markRead} actions={actions} />}
            {tab === 'manual' && entry && <EntryPaper key={entry.id} entry={entry} page={page} actions={actions} />}
            {tab === 'trouble' && error && <ErrorPaper key={error.code} record={error} actions={actions} />}
            {tab === 'trouble' && problem && <EntryPaper key={problem.id} entry={problem} page={page} actions={actions} />}
          </div>
        </div>
      </div>
    </div>
  );
}
