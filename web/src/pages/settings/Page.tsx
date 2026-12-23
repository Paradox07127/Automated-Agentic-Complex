import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type FocusEvent, type KeyboardEvent, type ReactNode } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate, useRouterState } from '@tanstack/react-router';
import { useTranslation } from 'react-i18next';
import { getBridge } from '../../bridge';
import { gameClips } from '../../design/gameClips.generated';
import i18next from '../../i18n';
import { BLACKLIST_KEY } from '../../data/blacklist';
import { bridgeFailure } from '../../domain/errorText';
import { dropRecordReads } from '../../data/accessReset';
import { DIAG_STATE_KEY } from '../../data/diag';
import { refreshRuntime, runtimeKey } from '../../data/runtime';
import { useDemo } from '../../shell/demo';
import { useDevMode } from '../../shell/devMode';
import { EdgeDeco } from '../../shell/EdgeDeco';
import { PageHeaderSlot } from '../../shell/headerSlot';
import { navigate as navTo } from '../../shell/nav';
import { pluginKey, usePlugins } from '../../shell/plugins';
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import { Banner, Btn, ErrBar, Region, SRowFootScope, type RegionSource } from '../../ui';
import { Ground, PageMark, PowerState } from '../../ui/game';
import { startClip } from '../../ui/ToggleClip';
import { ApplyBar } from './ApplyBar';
import { runtimeView, SettingsCtx, type PageReset, type Reloadable, type SettingsCtxValue } from './ctx';
import type { Target } from './fields';
import { switchingText, useSwitching } from './flip';
import { AboutGroup } from './groups/About';
import { BehaviorGroup, RenderGroup } from './groups/Character';
import { GeneralGroup } from './groups/General';
import { KernelGroup } from './groups/Kernel';
import { engineStop, stepRow } from './groups/KernelSteps';
import { KeysGroup } from './groups/Keys';
import { SeeGroup } from './groups/See';
import { useSettingsModel } from './model';
import type { Native } from './native';
import { permUsers, usePerms } from './perms';
import { demoInit } from './demoInit';
import { DEFAULT_GROUP, DRAWN_WHEN, groupOf, isGroup, NATIVE_GROUPS, NEEDS_AGENTD, NOT_PI_ROWS, PI_ONLY_ROWS, pluginsSavedOn, rowOf, rowShown, SECTION_GROUP, searchSettings, DRAFT_SECTION, type RegEntry } from './registry';
import type { GroupId } from '../../domain/pageTabs';
import { SearchResults } from './SearchResults';
import { SetNav, SetSearch } from './SetNav';
import { SettingsOverlays } from './SettingsOverlays';
import { LeaveGuard } from './LeaveGuard';
import { LoadStrip } from './LoadStrip';
import { useSettingsData } from './useSettingsData';
import { SHOWN_WHEN } from '../character/sections';
import styles from './Page.module.css';

const GROUPS: Record<Exclude<GroupId, 'perm'>, ComponentType> = {
  general: GeneralGroup,
  behavior: BehaviorGroup,
  render: RenderGroup,
  kernel: KernelGroup,
  privacy: SeeGroup,
  keys: KeysGroup,
  about: AboutGroup,
};

const QUERY: Record<Exclude<Reloadable, 'runtime' | 'purged'>, readonly string[]> = { models: ['settings', 'models'], diag: DIAG_STATE_KEY, blacklist: BLACKLIST_KEY, scopes: ['settings', 'scopes'] };

/** The read-only cause, said once in the bar above the group; the rows do not repeat it. */
const nativeRoText = () => i18next.t('settings:page.nativeRo');

const ROW = '[data-row]';
const STOPS = 'button, input, select, textarea, [href], [tabindex]';
/** Fields and open lists keep ↑↓ for themselves. */
const OWN_ARROWS = 'input:not([type="range"]), textarea, [contenteditable="true"], [role="listbox"], [role="menu"], [role="spinbutton"], [role="grid"], [role="dialog"], [role="alertdialog"]';

/** ↑↓ on a row's control moves to the next or previous row's first control, as the game's settings cursor; ←→ stay with the control. */
function moveRow(e: KeyboardEvent<HTMLElement>) {
  if ((e.key !== 'ArrowDown' && e.key !== 'ArrowUp') || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
  const at = e.target as HTMLElement;
  const row = at.closest(ROW);
  if (!row || !e.currentTarget.contains(row) || at.closest(OWN_ARROWS)) return;
  e.preventDefault();
  e.stopPropagation();
  const first = new Map<Element, HTMLElement>();
  for (const el of e.currentTarget.querySelectorAll<HTMLElement>(STOPS)) {
    const r = el.closest(ROW);
    if (!r || r === row || first.has(r) || el.tabIndex < 0 || el.matches(':disabled') || el.closest('[inert], [hidden], [aria-hidden="true"], [data-stub="InfoTip"]')) continue;
    first.set(r, el);
  }
  const stops = [...first.values()];
  const after = (el: HTMLElement) => (at.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
  const next = e.key === 'ArrowDown' ? stops.find(after) : stops.filter((el) => !after(el)).at(-1);
  next?.focus();
}

/** `?state=loading` / `?state=error` stand in for the config.json read; the agentd reads stay real. */
const DEMO_NATIVE: Record<'loading' | 'error', RegionSource<Native>> = {
  loading: { status: 'pending', data: undefined },
  error: {
    status: 'error',
    data: undefined,
    get error() {
      return new Error(i18next.t('settings:page.configUnreadable'));
    },
  },
};

function useSearchParams(features: boolean) {
  const search = useRouterState({ select: (s) => s.location.searchStr });
  return useMemo(() => {
    const p = new URLSearchParams(search);
    const g = p.get('group');
    const linked = p.get('item');
    // 功能 has a node for every plug-in switch, plugins.harness_bridge's too.
    const item = linked ? (features && PLUGINS.some((x) => pluginKey(x.id) === linked) ? linked : rowOf(linked)) : null;
    // A row opens the group it is in now, whatever group the link names.
    const own = item != null ? groupOf(item) : null;
    const away = !features && (own === 'perm' || (own == null && g === 'perm'));
    const group = features ? 'perm' : own != null && own !== 'perm' ? own : isGroup(g) && g !== 'perm' ? g : DEFAULT_GROUP;
    return { group, item, away, q: features ? '' : (p.get('q') ?? '') };
  }, [search, features]);
}

// Navigating keeps the view flags so a light-theme or still session stays in that mode, and 功能 in its list.
const carry = (prev: Record<string, unknown>, next: Record<string, string>): Record<string, unknown> => ({
  ...next, ...Object.fromEntries(['theme', 'still', 'view'].filter((k) => prev[k] !== undefined).map((k) => [k, prev[k]])),
});

export function SettingsPage() {
  const { demo } = useDemo();
  return <SettingsBody key={demo ?? 'none'} />;
}

/** 设置, or with `features` the 功能 page; `board` replaces the scrolling list. */
export function SettingsBody({ features = false, board }: { features?: boolean; board?: ReactNode }) {
  const { t } = useTranslation(['settings', 'common']);
  const { state, demo, still } = useDemo();
  const { group, item, away, q: urlQ } = useSearchParams(features);
  const navigate = useNavigate();
  const bridge = getBridge();
  const qc = useQueryClient();
  const data = useSettingsData(demo);
  const nativeQ: RegionSource<Native> = state === 'loading' || state === 'error' ? DEMO_NATIVE[state] : data.native;
  const runtime = useMemo(() => (data.runtime.data ? runtimeView(data.runtime.data) : null), [data.runtime.data]);
  const reload = useCallback(
    (what: Reloadable) => (what === 'purged' ? dropRecordReads(qc) : void qc.invalidateQueries({ queryKey: what === 'runtime' ? runtimeKey(demo) : QUERY[what] })),
    [qc, demo],
  );
  const merge = useCallback(
    (target: Target, reply: unknown) => {
      const key = target === 'runtime' ? runtimeKey(demo) : ['settings', target];
      qc.setQueryData(key, (old: object | undefined) => ({ ...old, ...(reply as object) }));
    },
    [qc, demo],
  );
  const model = useSettingsModel(useMemo(() => demoInit(demo), [demo]), {
    native: nativeQ.data ?? null,
    runtime: data.runtime.data ?? null,
    models: data.models.data ?? null,
    agentdStartedAt: data.view.agentdStartedAt,
    merge,
    reload,
  });
  const [q, setQ] = useState(urlQ);
  const devMode = useDevMode();
  const running = usePlugins();
  const [hl, setHl] = useState<string | null>(item);
  const [sel, setSel] = useState<string | null>(item);
  const [pageReset, setPageReset] = useState<PageReset | null>(null);
  const main = useRef<HTMLDivElement>(null);
  const page = useRef<HTMLDivElement>(null);
  const agentdOff = data.connection.data === 'offline';
  const nativeErr = nativeQ.status === 'error';
  const nativeRead = nativeQ.data != null;
  const nativeRo = nativeErr && NATIVE_GROUPS.includes(group);
  const ro = (agentdOff && NEEDS_AGENTD.includes(group)) || nativeRo;
  const switching = useSwitching(model);

  const { perms, recheckPerms } = usePerms(bridge);
  const [runtimeChecking, setRuntimeChecking] = useState(false);
  const recheckRuntime = useCallback(async () => {
    setRuntimeChecking(true);
    const r = await refreshRuntime(qc, demo).catch(() => null);
    setRuntimeChecking(false);
    return r ? runtimeView(r) : null;
  }, [qc, demo]);

  // Each jump is a new history entry, also one to the row the page is on.
  const landing = useRouterState({ select: (s) => s.location.state.__TSR_key });
  useEffect(() => {
    setHl(item);
    if (item) setSel(item);
  }, [item, landing]);
  // A link from outside the page lands without remounting it: the search it opens with replaces the one typed.
  useEffect(() => setQ(urlQ), [urlQ, item, group]);
  useEffect(() => {
    if (!hl) return;
    let t: number | undefined;
    const land = () => {
      const row = document.getElementById(`set-${hl}`);
      if (!row) return;
      wait.disconnect();
      // A notification kind's row has no box of its own (`display: contents`); its first cell does.
      (getComputedStyle(row).display === 'contents' ? row.firstElementChild : row)?.scrollIntoView?.({ block: 'center' });
      if (!still) t = window.setTimeout(() => setHl(null), 1600);
    };
    // Its page may still be reading: folds open by the mark, so its time runs only once the row is there.
    const wait = new MutationObserver(land);
    wait.observe(page.current!, { childList: true, subtree: true });
    land();
    return () => {
      wait.disconnect();
      window.clearTimeout(t);
    };
  }, [hl, group, still, runtime, nativeRead]);
  useEffect(() => {
    if (main.current && !item) main.current.scrollTop = 0;
  }, [group, item]);

  const opened = useRef(false);
  useEffect(() => {
    if (demo !== 'confirm-danger' || opened.current || !data.native.data) return;
    opened.current = true;
    const id = item ?? 'wintext';
    if (data.native.data.rows[id]?.destructive) model.set(id, false);
  }, [demo, item, model, data.native.data]);

  const go = useCallback(
    (next: Record<string, string>) => void navigate({ to: features ? '/features' : '/settings', search: (prev: Record<string, unknown>) => carry(prev, next), replace: true }),
    [navigate, features],
  );
  useEffect(() => {
    if (away) void navigate({ to: '/features', search: (prev: Record<string, unknown>) => carry(prev, item ? { item, focus: `set-${item}` } : {}), replace: true });
  }, [away, item, navigate]);
  const goRow = useCallback(
    (key: string, g?: GroupId) => {
      const row = rowOf(key);
      const target = g ?? groupOf(row) ?? group;
      // The plug-in rows are on 功能, the rest in 设置: a row on the other page is a jump there.
      if ((target === 'perm') !== features) return navTo(target === 'perm' ? { page: 'features', item: row } : { page: 'settings', group: target, item: row });
      setQ('');
      setHl(row);
      setSel(row);
      go(features ? { item: row } : { group: target, item: row });
    },
    [go, group, features],
  );
  const goGroup = useCallback(
    (g: GroupId) => {
      setQ('');
      setSel(null);
      go({ group: g });
    },
    [go],
  );
  const pickResult = (r: RegEntry) => {
    if (r.group === '@memory') return navTo({ page: 'memory', view: 'about' });
    if (r.group === '@mmd') return navTo({ page: 'character', pane: 'mmd' });
    goRow(r.id, r.group);
  };

  const attention: Record<string, string> = {};
  if (data.view.voice?.state === 'unreachable') attention.tts = t('page.attention.voice');
  const pluginsOn = pluginsSavedOn(running, model.vals);
  for (const p of perms) {
    const users = permUsers(p.kind, pluginsOn, model.vals.sysnotify === true, true);
    if ((p.state === 'denied' || p.state === 'notDetermined') && users.length) attention[p.kind] = t('perms.attention', { perm: p.label, features: users.join(t('listSep')) });
  }
  const engine = runtime && engineStop(model.vals, runtime, data.models.data ?? null);
  if (engine) attention[stepRow(engine.step, runtime!.selected === 'pi')] = engine.reason;
  const reasons: Partial<Record<GroupId, string[]>> = {};
  for (const [id, why] of Object.entries(attention)) {
    const g = groupOf(id);
    if (g) (reasons[g] ??= []).push(why);
  }
  const marks = Object.fromEntries(Object.entries(reasons).map(([g, list]) => [g, t('page.attention.group', { list: list.join(t('listSep')) })])) as Partial<Record<GroupId, string>>;
  const drafts = [...new Set(Object.keys(model.draft).map((k) => SECTION_GROUP[DRAFT_SECTION[k] ?? ''] ?? null))].filter((g): g is GroupId => g != null);

  const ctx: SettingsCtxValue = {
    model,
    ro,
    roReason: nativeRo ? nativeRoText() : t('page.agentdRo'),
    agentdOff,
    nativeErr,
    hl,
    foot: true,
    sel,
    demo,
    item,
    caps: bridge.capabilities,
    native: nativeQ.data ?? null,
    schema: data.schema.data ?? null,
    runtime,
    runtimeChecking,
    recheckRuntime,
    models: data.models.data ?? null,
    diag: data.view,
    blacklist: data.blacklist.data ?? null,
    scopes: data.scopes.data ?? null,
    reload,
    perms,
    recheckPerms,
    attention,
    goRow,
    goPage: navTo,
    pageReset,
    setPageReset,
  };
  const pi = model.value('kernel') === 'pi';
  // useRowShown's answer inside the groups; that hook reads SettingsCtx, which this component provides below, so it would see none here.
  const shownRow = (id: string) => rowShown(id, pluginsOn, devMode || id === item, pi);
  const drawn = (id: string) => DRAWN_WHEN[id]?.((v) => model.value(v)) !== false;
  const results = !features && q.trim()
    ? searchSettings(q).filter((r) => SHOWN_WHEN[r.id]?.(model.vals) !== false && drawn(r.id) &&!(pi ? NOT_PI_ROWS : PI_ONLY_ROWS).has(r.id) && shownRow(r.id)
      && (r.section !== t('sections.permissions') || r.id === 'perms' || perms.some((p) => p.kind === r.id && p.state !== 'loading')))
    : null;
  const view = results ? 'search' : group;

  // settingIn on mount; settingChange on the list whenever another group or the search takes it.
  const shown = useRef(view);
  useLayoutEffect(() => {
    startClip(gameClips.settingIn, page.current);
  }, []);
  useLayoutEffect(() => {
    if (shown.current === view) return;
    shown.current = view;
    startClip(gameClips.settingChange, main.current);
  }, [view]);
  // 功能 ('perm') draws its board in place of a group.
  const Group = group === 'perm' ? Fragment : GROUPS[group];
  const focusRow = (e: FocusEvent<HTMLElement>) => {
    const row = (e.target as Element).closest(ROW)?.getAttribute('data-row');
    if (row) setSel(row);
  };
  const openConfig = () =>
    void bridge.app.action('open_config').then(
      () => model.notify({ message: t('page.configOpened') }),
      (e: unknown) => {
        const message = bridgeFailure(e).code === 'not_implemented' ? t('page.configCannotOpen') : t('page.configOpenFailed');
        model.notify({ message, severity: 'warning' });
      },
    );

  const roBar = nativeRo && (
    <ErrBar
      message={nativeRoText()}
      extra={
        <Btn go onClick={openConfig}>
          {t('page.openConfig')}
        </Btn>
      }
    />
  );

  // Only the groups holding config.json rows wait for it; a failed read leaves them read-only under the error bar.
  const nativePending = NATIVE_GROUPS.includes(group) && nativeQ.status === 'pending';
  const onBoard = board != null && !away && !nativePending;
  // data-more while rows lie below the list's bottom edge: the edge fades, so a row cut there reads as more to scroll to.
  useEffect(() => {
    const el = main.current;
    if (!el) return;
    const more = () => el.toggleAttribute('data-more', el.scrollTop + el.clientHeight < el.scrollHeight - 1);
    more();
    const ro = new ResizeObserver(more);
    ro.observe(el);
    if (el.firstElementChild) ro.observe(el.firstElementChild);
    el.addEventListener('scroll', more, { passive: true });
    return () => {
      ro.disconnect();
      el.removeEventListener('scroll', more);
    };
  }, [onBoard]);
  let body;
  if (away) body = null;
  else if (results) body = <SearchResults q={q} results={results} onPick={pickResult} />;
  else if (nativePending)
    body = (
      <Region q={nativeQ} what={t(features ? 'common:nav.features' : 'common:nav.settings')} reserve={{ rows: 8 }} onRetry={() => void data.native.refetch()}>
        {() => null}
      </Region>
    );
  else if (agentdOff && NEEDS_AGENTD.includes(group))
    body = switching.length ? (
      <>
        <Banner severity="info" title={t('page.agentdTitle')} desc={switchingText(switching)} />
        <Group />
      </>
    ) : (
      <PowerState
        state="unlinked"
        mode="block"
        title={t('page.agentdTitle')}
        reason={t('page.agentdOff')}
        action={{ label: t('common:actions.restartBackgroundService'), onClick: () => void model.restartBackend() }}
      >
        <Group />
      </PowerState>
    );
  else body = <Group />;

  return (
    <SettingsCtx.Provider value={ctx}>
      <div ref={page} className={styles.page} data-group={group} data-view={features ? 'features' : undefined} data-demo={demo ?? undefined}>
        <div className={styles.frost} aria-hidden="true">
          <Ground tone="frost" />
        </div>
        <EdgeDeco />
        {!features && <PageMark />}
        {!features && (
          <PageHeaderSlot
            tabs={<SetNav group={group} searching={!!results} marks={marks} drafts={drafts} onGroup={goGroup} />}
            right={<SetSearch q={q} onQ={setQ} onEnter={() => results?.[0] && pickResult(results[0])} />}
          />
        )}
        <SRowFootScope>
          {onBoard ? (
            <div className={styles.board} onKeyDownCapture={moveRow} onFocus={focusRow}>
              {roBar}
              {board}
            </div>
          ) : (
            <div className={styles.main} ref={main} onKeyDownCapture={moveRow} onFocus={focusRow}>
              <div className={styles.inner} data-g="content">
                {roBar}
                {!features && !results && !away && <LoadStrip />}
                <div key={view} data-group={view} data-g="list">
                  {body}
                </div>
              </div>
            </div>
          )}
          <ApplyBar group={results ? null : group} features={features} />
        </SRowFootScope>
      </div>
      <SettingsOverlays />
      <LeaveGuard />
    </SettingsCtx.Provider>
  );
}
