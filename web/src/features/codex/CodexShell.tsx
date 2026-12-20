import { useEffect, useMemo, useState, type ReactNode } from 'react';
import ids from '../../../../protocol/ids.json' with { type: 'json' };
import type { NavTarget } from '../../shell/nav';
import type { PluginId } from '../../../../protocol/plugins/plugins.generated.mts';
import type { PluginState } from '../../shell/plugins';
import {
  CODEX_GROUPS,
  codexGroupEntries,
  mergeCodex,
  searchCodex,
} from './data';
import { extractHeadings, MarkdownView } from './MarkdownView';
import { CapabilityMatrix, HotkeyReference } from './ReferenceView';
import { CodexSchematic } from './Schematics';
import { SearchModal } from './SearchModal';
import { StartView } from './StartView';
import type {
  CodexEntry,
  CodexGoal,
  CodexGuide,
  CodexNotice,
  CodexRemoteBundle,
  CodexShowcaseItem,
  CodexTab,
  SetupTier,
} from './types';
import styles from './CodexShell.module.css';

export interface CodexShellProps {
  mode: 'embedded' | 'web';
  initialTab?: CodexTab;
  initialEntryId?: string;
  initialGuideId?: string;
  initialGoal?: CodexGoal;
  initialQuery?: string;
  initialSection?: string;
  /** Live plugin on/off map (in embedded app mode). */
  plugins?: Partial<PluginState>;
  /** Replaces `{key:hk_x}` placeholders with user's actual hotkeys. */
  formatKeys?: (text: string) => string;
  /** Optional online-synced codex bundle merged over offline builtin docs. */
  remoteBundle?: CodexRemoteBundle | null;
  syncState?: 'builtin' | 'syncing' | 'synced' | 'offline';
  syncLabel?: string;
  onSync?: () => void;
  /** Embedded mode actions. */
  onNavigate?: (target: NavTarget) => void;
  onStartTour?: (tourId: string) => void;
  onAskCharacter?: (prompt: string) => void;
  onReplayPageTour?: () => void;
  onReplayOnboarding?: () => void;
  onClose?: () => void;
  /** Optional diagnostics slot rendered inside Notice & Reference tab (in embedded app mode). */
  diagnosticsSlot?: ReactNode;
  errorCount?: number;
  defaultLang?: 'zh' | 'en';
}

const DEFAULT_KEYS: Record<'mac' | 'win', Record<string, string>> = {
  mac: {
    hk_ptt: '右侧 Option',
    hk_talk: '未设置',
    hk_quick: '⌃⌥Space',
    hk_hide: '⌃⌥H',
    hk_look: '⌃⌥L',
    hk_sel: '⌃⌥S',
    hk_pass: '⌃⌥P',
    hk_wheel: '⌃⌥R',
    hk_cmdk: '⌘K',
    hk_new: '⌘N',
    hk_page_overview: '⌘1',
  },
  win: {
    hk_ptt: '右侧 Ctrl',
    hk_talk: '未设置',
    hk_quick: 'Ctrl+Alt+Space',
    hk_hide: 'Ctrl+Alt+H',
    hk_look: 'Ctrl+Alt+L',
    hk_sel: 'Ctrl+Alt+S',
    hk_pass: 'Ctrl+Alt+P',
    hk_wheel: 'Ctrl+Alt+R',
    hk_cmdk: 'Ctrl+K',
    hk_new: 'Ctrl+N',
    hk_page_overview: 'Ctrl+1',
  },
};

const GOAL_LIST: ReadonlyArray<{ id: CodexGoal; zh: string; en: string }> = [
  { id: 'all', zh: '全部能力', en: 'All' },
  { id: 'companion', zh: '陪聊与语音', en: 'Chat & Voice' },
  { id: 'screen', zh: '看屏幕一起做事', en: 'Screen & Tasks' },
  { id: 'coding', zh: '接我的编码工具', en: 'Dev Tools' },
  { id: 'creative', zh: '跳舞换装与打牌', en: 'Dance & Games' },
];

const TIER_LABEL: Record<SetupTier, { zh: string; en: string }> = {
  ready: { zh: '开箱即用', en: 'READY' },
  account: { zh: '需模型账号', en: 'MODEL KEY' },
  self_host: { zh: '需自建服务', en: 'SELF-HOST' },
};

function detectOs(): 'mac' | 'win' {
  if (typeof navigator !== 'undefined' && /win/i.test(navigator.userAgent)) return 'win';
  return 'mac';
}

export function CodexShell({
  mode,
  initialTab,
  initialEntryId,
  initialGuideId,
  initialGoal = 'all',
  initialQuery = '',
  initialSection,
  plugins,
  formatKeys,
  remoteBundle,
  syncState = 'builtin',
  syncLabel,
  onSync,
  onNavigate,
  onStartTour,
  onAskCharacter,
  onReplayPageTour,
  onReplayOnboarding,
  onClose,
  diagnosticsSlot,
  errorCount = 0,
  defaultLang = 'zh',
}: CodexShellProps) {
  const [lang, setLang] = useState<'zh' | 'en'>(defaultLang);
  const en = lang === 'en';
  const [os, setOs] = useState<'mac' | 'win'>(detectOs);
  const resolvedInitialTab: CodexTab =
    initialEntryId ? 'manual' : initialGuideId ? 'guides' : initialTab ?? 'start';
  const [tab, setTab] = useState<CodexTab>(resolvedInitialTab);
  const [goal, setGoal] = useState<CodexGoal>(initialGoal);
  const [query, setQuery] = useState(initialQuery);
  const [searchOpen, setSearchOpen] = useState(false);
  const [copiedAi, setCopiedAi] = useState(false);

  const codex = useMemo(() => mergeCodex(remoteBundle), [remoteBundle]);
  const [entryId, setEntryId] = useState<string>(initialEntryId ?? codex.entries[0]?.id ?? 'ai-chat');
  const [guideId, setGuideId] = useState<string>(initialGuideId ?? codex.guides[0]?.id ?? 'local-models');
  const [noticeSub, setNoticeSub] = useState<string>(initialSection ?? codex.notices[0]?.id ?? 'notice-welcome');
  const [startSection, setStartSection] = useState<string | undefined>(initialSection);

  useEffect(() => {
    if (initialEntryId) {
      setTab('manual');
      setEntryId(initialEntryId);
    } else if (initialGuideId) {
      setTab('guides');
      setGuideId(initialGuideId);
    } else if (initialTab) {
      setTab(initialTab);
      if (initialTab === 'notice' && initialSection) setNoticeSub(initialSection);
      if (initialTab === 'start' && initialSection) setStartSection(initialSection);
    }
  }, [initialEntryId, initialGuideId, initialTab, initialSection]);

  // Global `/` or `⌘K` search shortcut inside standalone docs site
  useEffect(() => {
    if (mode !== 'web') return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const typing = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable);
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setSearchOpen((v) => !v);
      } else if (!typing && e.key === '/') {
        e.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mode]);

  const resolveKeys = (text: string) => {
    if (formatKeys) return formatKeys(text);
    const map = DEFAULT_KEYS[os];
    return text.replace(/\{key:([a-z0-9_]+)\}/gi, (_, k: string) => map[k] ?? k);
  };

  const searched = useMemo(() => searchCodex(query, codex), [query, codex]);
  const activeEntry: CodexEntry | undefined =
    codex.entries.find((e) => e.id === entryId) ?? searched.entries[0] ?? codex.entries[0];
  const activeGuide: CodexGuide | undefined =
    codex.guides.find((g) => g.id === guideId) ?? searched.guides[0] ?? codex.guides[0];
  const activeNotice: CodexNotice | undefined =
    codex.notices.find((n) => n.id === noticeSub) ?? codex.notices[0];

  const entryIdx = activeEntry ? codex.entries.findIndex((e) => e.id === activeEntry.id) : -1;
  const prevEntry = entryIdx > 0 ? codex.entries[entryIdx - 1] : undefined;
  const nextEntry = entryIdx >= 0 && entryIdx < codex.entries.length - 1 ? codex.entries[entryIdx + 1] : undefined;

  const entryHeadings = useMemo(
    () => (activeEntry ? extractHeadings(activeEntry.body) : []),
    [activeEntry],
  );
  const guideHeadings = useMemo(
    () => (activeGuide ? extractHeadings(en ? activeGuide.bodyEn : activeGuide.bodyZh) : []),
    [activeGuide, en],
  );

  const showcaseItems = useMemo(() => {
    const base = query.trim() ? searched.showcase : codex.showcase;
    return goal === 'all' ? base : base.filter((x) => x.goal === goal);
  }, [query, searched.showcase, codex.showcase, goal]);

  const openEntry = (id: string) => {
    setEntryId(id);
    setTab('manual');
  };

  const openGuide = (id: string) => {
    setGuideId(id);
    setTab('guides');
  };

  const jumpTab = (nextTab: CodexTab, opts?: { entryId?: string; guideId?: string; section?: string }) => {
    setTab(nextTab);
    if (opts?.entryId) setEntryId(opts.entryId);
    if (opts?.guideId) setGuideId(opts.guideId);
    if (nextTab === 'notice' && opts?.section) setNoticeSub(opts.section);
    if (nextTab === 'start' && opts?.section) setStartSection(opts.section);
  };

  const copyForAi = (title: string, body: string) => {
    const prompt = en
      ? `# Agentic Complex Setup Context: ${title}\n\nPlease help me configure or troubleshoot this feature step by step based on the official documentation below:\n\n${body}`
      : `# Agentic Complex 配置上下文：${title}\n\n请根据以下官方文档，一步步帮我配置或排查这个问题：\n\n${body}`;
    void navigator.clipboard?.writeText(prompt).then(() => {
      setCopiedAi(true);
      window.setTimeout(() => setCopiedAi(false), 1800);
    });
  };

  const pluginOn = (id?: PluginId): boolean | null => {
    if (!id || !plugins) return null;
    return plugins[id] === true;
  };

  const renderShowcaseCard = (item: CodexShowcaseItem) => {
    const on = pluginOn(item.id);
    const tierText = TIER_LABEL[item.tier][en ? 'en' : 'zh'];
    return (
      <article key={item.id} className={styles.capCard} data-cap={item.id}>
        <div className={styles.capCardHead}>
          <span className={styles.capCode}>{item.code}</span>
          <div className={styles.capMetaRight}>
            <span className={styles.tierBadge} data-tier={item.tier}>
              {tierText}
            </span>
            {on !== null && (
              <span className={styles.liveState} data-on={on}>
                <span className={styles.liveDot} />
                {on ? (en ? 'ON' : '已开启') : en ? 'OFF' : '未开'}
              </span>
            )}
          </div>
        </div>
        <div className={styles.capVisual}>
          <CodexSchematic id={item.id} compact />
        </div>
        <div className={styles.capBody}>
          <h3 className={styles.capTitle}>{en ? item.titleEn : item.title}</h3>
          <p className={styles.capDesc}>{en ? item.taglineEn : item.tagline}</p>
          <div className={styles.capTriggers}>
            {(en ? item.triggersEn : item.triggers).map((tr, i) => (
              <span key={i} className={styles.triggerTag}>
                {resolveKeys(tr)}
              </span>
            ))}
          </div>
        </div>
        <div className={styles.capFoot}>
          {mode === 'embedded' && onNavigate && (
            <button type="button" className={`${styles.btnPrimary} ${styles.btnSm}`} onClick={() => onNavigate(item.target)}>
              {on ? (en ? 'Open' : '去设置') : en ? 'Enable' : '去开启'}
            </button>
          )}
          {mode === 'embedded' && item.tour && onStartTour && (
            <button type="button" className={`${styles.btnSecondary} ${styles.btnSm}`} onClick={() => onStartTour(item.tour!)}>
              {en ? 'Guide me' : '带我用'}
            </button>
          )}
          <button
            type="button"
            className={`${mode === 'web' ? styles.btnPrimary : styles.btnSecondary} ${styles.btnSm}`}
            onClick={() => openEntry(item.docId)}
          >
            {en ? 'Manual' : '看说明'}
          </button>
          {item.guideId && (
            <button type="button" className={`${styles.btnSecondary} ${styles.btnSm}`} onClick={() => openGuide(item.guideId!)}>
              {en ? 'Deploy' : '部署'}
            </button>
          )}
        </div>
      </article>
    );
  };

  return (
    <div className={styles.shell} data-mode={mode} data-codex-shell="">
      <div className={styles.backdrop} aria-hidden="true" />

      {/* Top Endfield terminal header */}
      <header className={styles.topBar}>
        <div className={styles.brand}>
          <div className={styles.brandMark} aria-hidden="true">
            AC
          </div>
          <div className={styles.brandText}>
            <span className={styles.brandKicker}>
              TERMINAL CODEX // {mode === 'embedded' ? 'IN-APP NOTICE' : 'AGENTIC COMPLEX DOCS'}
            </span>
            <h2 className={styles.brandTitle}>
              {en ? 'Terminal Guide & System Notice' : '终端指南与系统公告'}
            </h2>
          </div>
        </div>

        <div className={styles.topControls}>
          <div className={styles.osSwitch} role="group" aria-label={en ? 'Platform shortcuts' : '平台快捷键切换'}>
            <button type="button" className={styles.osBtn} aria-pressed={os === 'mac'} onClick={() => setOs('mac')}>
              macOS
            </button>
            <button type="button" className={styles.osBtn} aria-pressed={os === 'win'} onClick={() => setOs('win')}>
              Win
            </button>
          </div>
          {onSync && (
            <button
              type="button"
              className={styles.syncChip}
              data-state={syncState}
              data-updated={codex.version !== 'builtin'}
              onClick={onSync}
              title={en ? 'Check online docs & notice updates' : '检查在线文档与公告更新'}
            >
              <span className={styles.syncDot} />
              <span>
                {syncLabel ??
                  (syncState === 'syncing'
                    ? en
                      ? 'SYNCING...'
                      : '同步中...'
                    : syncState === 'synced'
                      ? en
                        ? `SYNCED · ${codex.version}`
                        : `已同步 · ${codex.version}`
                      : syncState === 'offline'
                        ? en
                          ? 'OFFLINE CACHE'
                          : '离线就绪'
                        : en
                          ? 'BUILTIN · SYNC'
                          : '内置离线 · 检查更新')}
              </span>
            </button>
          )}
          <button
            type="button"
            className={styles.langToggle}
            onClick={() => setLang((l) => (l === 'zh' ? 'en' : 'zh'))}
            aria-label="Switch language"
          >
            {en ? '中文' : 'EN'}
          </button>
          {mode === 'web' && (
            <a className={styles.langToggle} href="./llms.txt" target="_blank" rel="noreferrer">
              llms.txt
            </a>
          )}
          {mode === 'embedded' && onClose && (
            <button type="button" className={styles.closeBtn} onClick={onClose} aria-label={en ? 'Close' : '关闭'}>
              ✕
            </button>
          )}
        </div>
      </header>

      {/* Primary progressive tabs + search trigger/bar */}
      <div className={styles.tabStrip}>
        <div className={styles.tabs} role="tablist" aria-label={en ? 'Codex sections' : '指南分区'}>
          {(
            [
              { id: 'start', code: '01', zh: '快速开始', en: 'Get Started' },
              { id: 'showcase', code: '02', zh: '功能图鉴', en: 'Showcase' },
              { id: 'manual', code: '03', zh: '使用手册', en: 'Manual' },
              { id: 'guides', code: '04', zh: '部署与微调', en: 'Deploy & Tune' },
              { id: 'notice', code: '05', zh: '公告与排障', en: 'Ref & Notices' },
            ] as const
          ).map((t) => (
            <button
              key={t.id}
              type="button"
              role="tab"
              className={styles.tabBtn}
              aria-selected={tab === t.id}
              data-codex-tab={t.id}
              onClick={() => setTab(t.id)}
            >
              <span className={styles.tabCode}>{t.code}</span>
              <span>{en ? t.en : t.zh}</span>
              {t.id === 'notice' && errorCount > 0 && <span className={styles.tabBadge}>{errorCount}</span>}
            </button>
          ))}
        </div>

        {mode === 'web' ? (
          <button type="button" className={styles.searchTrigger} onClick={() => setSearchOpen(true)}>
            <span className={styles.searchTriggerLeft}>
              <span className={styles.searchMark}>//</span>
              <span>{en ? 'Search docs...' : '搜索全部文档...'}</span>
            </span>
            <kbd className={styles.kbdHint}>{os === 'win' ? 'Ctrl K' : '⌘K'}</kbd>
          </button>
        ) : (
          <label className={styles.searchWrap}>
            <span className={styles.searchMark} aria-hidden="true">
              //
            </span>
            <input
              type="search"
              className={styles.searchInput}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={en ? 'Filter manual, guides...' : '筛选手册、能力、排障...'}
              aria-label={en ? 'Search docs' : '搜索文档'}
            />
            {query && (
              <button type="button" className={styles.searchClear} onClick={() => setQuery('')} aria-label="Clear">
                ✕
              </button>
            )}
          </label>
        )}
      </div>

      {/* Main body */}
      <div className={styles.main}>
        {tab === 'start' && (
          <StartView
            mode={mode}
            en={en}
            os={os}
            activeSection={startSection}
            onJumpTab={jumpTab}
            onNavigate={onNavigate}
            onStartTour={onStartTour}
            onAskCharacter={onAskCharacter}
            onReplayOnboarding={onReplayOnboarding}
            onReplayPageTour={onReplayPageTour}
          />
        )}

        {tab === 'showcase' && (
          <div className={styles.showcaseScroll}>
            <div className={styles.fadeEnter}>
              <section className={styles.heroBanner}>
                <div className={styles.heroCopy}>
                  <div className={styles.heroKicker}>SYS.OVERVIEW // 15 MODULAR CAPABILITIES</div>
                  <h3 className={styles.heroTitle}>
                    {en
                      ? 'Everything she can do — toggle only what you need'
                      : '她能为你做的一切：按需开启，80% 核心陪伴零部署即用'}
                  </h3>
                  <p className={styles.heroSub}>
                    {en
                      ? 'Every feature is an independent module. Start with everyday chat & voice, then expand into screen guidance, desktop card games, MMD dance, or external coding agents whenever you want.'
                      : '每项功能都独立开关，无需一次性学完。日常陪聊、本机语音、桌面互动、跳舞和打牌都开箱可用；不知怎么选时，也可以直接开口问她。'}
                  </p>
                </div>
                <div className={styles.heroActions}>
                  {mode === 'embedded' && onAskCharacter && (
                    <button
                      type="button"
                      className={styles.btnPrimary}
                      onClick={() => onAskCharacter(en ? 'What features do you have and what should I try first?' : '你现在有哪些功能？根据我目前的配置，推荐我先试试哪些？')}
                    >
                      {en ? 'Ask her to recommend' : '直接问她推荐'}
                    </button>
                  )}
                  <button type="button" className={styles.btnSecondary} onClick={() => openGuide('local-models')}>
                    {en ? 'Local Model / API Guide' : '本地模型 / 接口接入'}
                  </button>
                  {mode === 'embedded' && onReplayPageTour && (
                    <button type="button" className={styles.btnSecondary} onClick={onReplayPageTour}>
                      {en ? 'Replay page tour' : '重看本页导览'}
                    </button>
                  )}
                  {mode === 'embedded' && onReplayOnboarding && (
                    <button type="button" className={styles.btnSecondary} onClick={onReplayOnboarding}>
                      {en ? 'First-time Setup' : '重新运行首次设置'}
                    </button>
                  )}
                </div>
              </section>

              <div className={styles.goalBar}>
                <div className={styles.goalPills} role="group" aria-label={en ? 'Filter by goal' : '按目标筛选'}>
                  {GOAL_LIST.map((g) => (
                    <button
                      key={g.id}
                      type="button"
                      className={styles.goalPill}
                      aria-pressed={goal === g.id}
                      onClick={() => setGoal(g.id)}
                    >
                      {en ? g.en : g.zh}
                    </button>
                  ))}
                </div>
                <div className={styles.tierLegend}>
                  <span>■ {en ? 'READY: Zero deploy' : '开箱即用：免部署'}</span>
                  <span>■ {en ? 'MODEL KEY: API / Ollama' : '需模型账号：云端或本机 Ollama'}</span>
                  <span>■ {en ? 'SELF-HOST: Optional GPU server' : '需自建服务：进阶可选'}</span>
                </div>
              </div>

              {showcaseItems.length > 0 ? (
                <div className={styles.cardGrid}>{showcaseItems.map(renderShowcaseCard)}</div>
              ) : (
                <div className={styles.emptyState}>
                  {en ? 'No matching capability found. Try switching to Manual tab.' : '没有匹配的能力卡片，可切到「使用手册」查看完整检索。'}
                </div>
              )}
            </div>
          </div>
        )}

        {tab === 'manual' && (
          <div className={styles.splitThree}>
            <aside className={styles.sidebar} aria-label={en ? 'Manual index' : '手册目录'}>
              {CODEX_GROUPS.map((g, gi) => {
                const items = codexGroupEntries(g.id, query.trim() ? searched.entries : codex.entries);
                if (items.length === 0) return null;
                return (
                  <div key={g.id} className={styles.sideGroup}>
                    <div className={styles.sideGroupHead}>
                      <span>
                        // {String(gi + 1).padStart(2, '0')} {en ? g.labelEn : g.label}
                      </span>
                      <span>{items.length}</span>
                    </div>
                    {items.map((item) => {
                      const on = pluginOn(item.plugin);
                      return (
                        <button
                          key={item.id}
                          type="button"
                          className={styles.sideItem}
                          aria-current={activeEntry?.id === item.id ? 'true' : undefined}
                          data-entry={item.id}
                          onClick={() => setEntryId(item.id)}
                        >
                          <span className={styles.sideItemTitle}>{item.title}</span>
                          {on !== null && <span className={styles.sideDot} data-on={on} />}
                        </button>
                      );
                    })}
                  </div>
                );
              })}
              {query.trim() && searched.entries.length === 0 && (
                <div className={styles.emptyState}>{en ? 'No manual entries matched.' : '没有找到匹配的手册条目。'}</div>
              )}
            </aside>

            <section className={styles.readerWrap}>
              {activeEntry ? (
                <>
                  <div className={styles.readerScroll} data-entry-open={activeEntry.id}>
                    <div className={`${styles.proseColumn} ${styles.fadeEnter}`} key={activeEntry.id}>
                      <div className={styles.breadcrumb}>
                        <span>{en ? 'Manual' : '使用手册'}</span>
                        <span aria-hidden="true">/</span>
                        <span>{CODEX_GROUPS.find((g) => g.id === activeEntry.group)?.[en ? 'labelEn' : 'label'] ?? activeEntry.group}</span>
                        <span aria-hidden="true">/</span>
                        <strong>{activeEntry.title}</strong>
                      </div>

                      <header className={styles.articleHeader}>
                        <div>
                          <div className={styles.articleKicker}>
                            <span>MANUAL // {activeEntry.id.toUpperCase()}</span>
                            {pluginOn(activeEntry.plugin) !== null && (
                              <span className={styles.tierBadge} data-tier={pluginOn(activeEntry.plugin) ? 'ready' : 'account'}>
                                {pluginOn(activeEntry.plugin) ? (en ? 'ENABLED' : '已开启') : en ? 'DISABLED' : '未开启'}
                              </span>
                            )}
                          </div>
                          <h3 className={styles.articleTitle}>{activeEntry.title}</h3>
                        </div>
                        {activeEntry.plugin && (
                          <div className={styles.articleSchematic}>
                            <CodexSchematic id={activeEntry.plugin} compact />
                          </div>
                        )}
                      </header>

                      <MarkdownView
                        text={resolveKeys(activeEntry.body)}
                        onOpenEntry={openEntry}
                        onOpenGuide={openGuide}
                        en={en}
                      />

                      {activeEntry.related.length > 0 && (
                        <div className={styles.relatedRow}>
                          <span className={styles.relatedLabel}>RELATED //</span>
                          {activeEntry.related.map((rid) => {
                            const rel = codex.entries.find((e) => e.id === rid);
                            if (!rel) return null;
                            return (
                              <button key={rid} type="button" className={`${styles.btnSecondary} ${styles.btnSm}`} onClick={() => openEntry(rid)}>
                                {rel.title}
                              </button>
                            );
                          })}
                        </div>
                      )}

                      <div className={styles.prevNext}>
                        {prevEntry ? (
                          <button type="button" className={styles.prevNextBtn} onClick={() => setEntryId(prevEntry.id)}>
                            <span className={styles.prevNextMeta}>{en ? '← PREVIOUS' : '← 上一篇'}</span>
                            <strong>{prevEntry.title}</strong>
                          </button>
                        ) : (
                          <span />
                        )}
                        {nextEntry && (
                          <button type="button" className={styles.prevNextBtn} onClick={() => setEntryId(nextEntry.id)}>
                            <span className={styles.prevNextMeta}>{en ? 'NEXT →' : '下一篇 →'}</span>
                            <strong>{nextEntry.title}</strong>
                          </button>
                        )}
                      </div>
                    </div>
                  </div>

                  <footer className={styles.actionBar}>
                    <div className={styles.actionGroup}>
                      {mode === 'embedded' && activeEntry.tour && onStartTour && (
                        <button type="button" className={styles.btnPrimary} onClick={() => onStartTour(activeEntry.tour!)}>
                          {en ? 'Walk me through' : '让她带我操作'}
                        </button>
                      )}
                      {mode === 'embedded' && activeEntry.target && onNavigate && (
                        <button
                          type="button"
                          className={activeEntry.tour ? styles.btnSecondary : styles.btnPrimary}
                          onClick={() => onNavigate(activeEntry.target!)}
                        >
                          {en ? 'Open in app' : '直达该设置'}
                        </button>
                      )}
                      {mode === 'embedded' && onAskCharacter && (
                        <button
                          type="button"
                          className={styles.btnSecondary}
                          onClick={() => onAskCharacter(en ? `Please walk me through how to use and configure "${activeEntry.title}".` : `请教我怎么使用和配置「${activeEntry.title}」`)}
                        >
                          {en ? 'Ask her about this' : '问她怎么用'}
                        </button>
                      )}
                    </div>
                    <div className={styles.actionGroup}>
                      <button
                        type="button"
                        className={styles.btnSecondary}
                        onClick={() => copyForAi(activeEntry.title, resolveKeys(activeEntry.body))}
                      >
                        {copiedAi ? (en ? 'Copied for AI ✓' : '已复制给 AI ✓') : en ? 'Copy for AI' : '复制给 AI 帮我配'}
                      </button>
                    </div>
                  </footer>
                </>
              ) : (
                <div className={styles.emptyState}>{en ? 'Select an entry on the left.' : '请从左侧选择一篇说明书。'}</div>
              )}
            </section>

            {/* Right On-This-Page TOC & Quick Facts */}
            <aside className={styles.tocRail} aria-label={en ? 'On this page' : '本页目录'}>
              <div className={styles.tocHead}>ON THIS PAGE</div>
              {entryHeadings.length > 0 ? (
                entryHeadings.map((h) => (
                  <button
                    key={h.id}
                    type="button"
                    className={`${styles.tocItem} ${h.level >= 3 ? styles.tocItemSub : ''}`}
                    onClick={() => document.getElementById(h.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                  >
                    {h.text}
                  </button>
                ))
              ) : (
                <div style={{ padding: '4px 8px', fontSize: 11, color: '#6b6b6b' }}>
                  {en ? 'Concise single-screen guide' : '精简一屏速览'}
                </div>
              )}
              {activeEntry && (
                <div className={styles.tocMetaBox}>
                  <div className={styles.tocMetaRow}>
                    <span className={styles.tocMetaKey}>DOC ID</span>
                    <span>{activeEntry.id}</span>
                  </div>
                  {activeEntry.plugin && (
                    <div className={styles.tocMetaRow}>
                      <span className={styles.tocMetaKey}>PLUGIN</span>
                      <span>{activeEntry.plugin}</span>
                    </div>
                  )}
                  <button
                    type="button"
                    className={`${styles.btnSecondary} ${styles.btnSm}`}
                    onClick={() => jumpTab('notice', { section: 'hotkeys' })}
                  >
                    {en ? 'View Shortcuts' : '查看快捷键总表'}
                  </button>
                </div>
              )}
            </aside>
          </div>
        )}

        {tab === 'guides' && (
          <div className={styles.splitThree}>
            <aside className={styles.sidebar} aria-label={en ? 'Deployment guides' : '部署与微调目录'}>
              <div className={styles.sideGroup}>
                <div className={styles.sideGroupHead}>
                  <span>// DEPLOY &amp; TUNE</span>
                  <span>{(query.trim() ? searched.guides : codex.guides).length}</span>
                </div>
                {(query.trim() ? searched.guides : codex.guides).map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    className={styles.sideItem}
                    aria-current={activeGuide?.id === g.id ? 'true' : undefined}
                    onClick={() => setGuideId(g.id)}
                  >
                    <span className={styles.sideItemTitle}>
                      <span className={styles.sideNum}>{g.code}</span> {en ? g.titleEn : g.title}
                    </span>
                  </button>
                ))}
              </div>
            </aside>

            <section className={styles.readerWrap}>
              {activeGuide ? (
                <>
                  <div className={styles.readerScroll}>
                    <div className={`${styles.proseColumn} ${styles.fadeEnter}`} key={activeGuide.id}>
                      <div className={styles.breadcrumb}>
                        <span>{en ? 'Deploy & Tune' : '部署与微调'}</span>
                        <span aria-hidden="true">/</span>
                        <strong>{en ? activeGuide.titleEn : activeGuide.title}</strong>
                      </div>
                      <header className={styles.articleHeader}>
                        <div>
                          <div className={styles.articleKicker}>
                            <span>GUIDE // {activeGuide.code}</span>
                            <span className={styles.tierBadge} data-tier={activeGuide.tier}>
                              {TIER_LABEL[activeGuide.tier][en ? 'en' : 'zh']}
                            </span>
                          </div>
                          <h3 className={styles.articleTitle}>{en ? activeGuide.titleEn : activeGuide.title}</h3>
                          <p className={styles.articleSub}>{en ? activeGuide.subtitleEn : activeGuide.subtitle}</p>
                          {(en ? activeGuide.hardwareEn : activeGuide.hardware) && (
                            <div className={styles.hardwareBar}>
                              <span className={styles.hardwareLabel}>REQ //</span>
                              <span>{en ? activeGuide.hardwareEn : activeGuide.hardware}</span>
                            </div>
                          )}
                        </div>
                        <div className={styles.articleSchematic}>
                          <CodexSchematic id={activeGuide.id} compact />
                        </div>
                      </header>

                      <MarkdownView
                        text={resolveKeys(en ? activeGuide.bodyEn : activeGuide.bodyZh)}
                        onOpenEntry={openEntry}
                        onOpenGuide={openGuide}
                        en={en}
                      />
                    </div>
                  </div>

                  <footer className={styles.actionBar}>
                    <div className={styles.actionGroup}>
                      {mode === 'embedded' && activeGuide.target && onNavigate && (
                        <button type="button" className={styles.btnPrimary} onClick={() => onNavigate(activeGuide.target!)}>
                          {en ? 'Open config page' : '前往配置页'}
                        </button>
                      )}
                      {mode === 'embedded' && activeGuide.tour && onStartTour && (
                        <button type="button" className={styles.btnSecondary} onClick={() => onStartTour(activeGuide.tour!)}>
                          {en ? 'Walk me through' : '让她带我配置'}
                        </button>
                      )}
                      {mode === 'embedded' && onAskCharacter && (
                        <button
                          type="button"
                          className={styles.btnSecondary}
                          onClick={() => onAskCharacter(en ? `Please walk me through "${activeGuide.titleEn}" step by step and check what my setup is missing.` : `请一步步带我完成「${activeGuide.title}」，并先帮我检查当前配置缺什么`)}
                        >
                          {en ? 'Ask her to help configure' : '让角色帮我查并配'}
                        </button>
                      )}
                    </div>
                    <div className={styles.actionGroup}>
                      <button
                        type="button"
                        className={styles.btnPrimary}
                        onClick={() => copyForAi(en ? activeGuide.titleEn : activeGuide.title, en ? activeGuide.bodyEn : activeGuide.bodyZh)}
                      >
                        {copiedAi ? (en ? 'Copied for AI ✓' : '已复制给 AI ✓') : en ? 'Copy full guide for AI' : '复制整篇给 AI 帮我配'}
                      </button>
                    </div>
                  </footer>
                </>
              ) : (
                <div className={styles.emptyState}>{en ? 'No deployment guide matched.' : '没有匹配的部署指南。'}</div>
              )}
            </section>

            {/* Right On-This-Page TOC */}
            <aside className={styles.tocRail} aria-label={en ? 'On this page' : '本页目录'}>
              <div className={styles.tocHead}>ON THIS PAGE</div>
              {guideHeadings.map((h) => (
                <button
                  key={h.id}
                  type="button"
                  className={`${styles.tocItem} ${h.level >= 3 ? styles.tocItemSub : ''}`}
                  onClick={() => document.getElementById(h.id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
                >
                  {h.text}
                </button>
              ))}
            </aside>
          </div>
        )}

        {tab === 'notice' && (
          <div className={styles.split}>
            <aside className={styles.sidebar} aria-label={en ? 'Reference & Notices' : '参考与公告目录'}>
              <div className={styles.sideGroup}>
                <div className={styles.sideGroupHead}>
                  <span>// QUICK REFERENCE</span>
                  <span>02</span>
                </div>
                <button
                  type="button"
                  className={styles.sideItem}
                  aria-current={noticeSub === 'hotkeys' ? 'true' : undefined}
                  onClick={() => setNoticeSub('hotkeys')}
                >
                  <span className={styles.sideItemTitle}>{en ? 'Shortcuts Cheat Sheet' : '快捷键速查表'}</span>
                </button>
                <button
                  type="button"
                  className={styles.sideItem}
                  aria-current={noticeSub === 'matrix' ? 'true' : undefined}
                  onClick={() => setNoticeSub('matrix')}
                >
                  <span className={styles.sideItemTitle}>{en ? 'Plug-ins & Permissions Matrix' : '插件权限与花费总表'}</span>
                </button>
              </div>

              <div className={styles.sideGroup}>
                <div className={styles.sideGroupHead}>
                  <span>// SYSTEM NOTICES</span>
                  <span>{codex.notices.length}</span>
                </div>
                {codex.notices.map((n) => (
                  <button
                    key={n.id}
                    type="button"
                    className={styles.sideItem}
                    aria-current={noticeSub === n.id ? 'true' : undefined}
                    onClick={() => setNoticeSub(n.id)}
                  >
                    <span className={styles.sideItemTitle}>{en && n.titleEn ? n.titleEn : n.title}</span>
                  </button>
                ))}
              </div>
              <div className={styles.sideGroup}>
                <div className={styles.sideGroupHead}>
                  <span>// TROUBLESHOOT</span>
                </div>
                {codexGroupEntries('trouble', codex.entries).map((e) => (
                  <button key={e.id} type="button" className={styles.sideItem} onClick={() => openEntry(e.id)}>
                    <span className={styles.sideItemTitle}>{e.title}</span>
                  </button>
                ))}
              </div>
            </aside>

            <section className={styles.readerWrap}>
              <div className={styles.readerScroll}>
                <div className={styles.proseColumn}>
                  {diagnosticsSlot && (
                    <div className={styles.diagSection}>
                      <div className={styles.diagHead}>
                        <h4 className={styles.diagTitle}>{en ? 'Recent System Diagnostics' : '当前运行诊断与近期报错'}</h4>
                        {onAskCharacter && (
                          <button
                            type="button"
                            className={`${styles.btnPrimary} ${styles.btnSm}`}
                            onClick={() => onAskCharacter(en ? 'Check my current runtime status and recent errors, and tell me what needs fixing.' : '帮我检查一下现在的运行状态和最近报错，告诉我哪里没配好该怎么修')}
                          >
                            {en ? 'Ask her to diagnose' : '让角色帮我排查'}
                          </button>
                        )}
                      </div>
                      {diagnosticsSlot}
                    </div>
                  )}

                  {noticeSub === 'hotkeys' ? (
                    <HotkeyReference os={os} en={en} formatKeys={formatKeys} />
                  ) : noticeSub === 'matrix' ? (
                    <CapabilityMatrix en={en} plugins={plugins} onOpenEntry={openEntry} />
                  ) : activeNotice ? (
                    <article className={styles.fadeEnter} key={activeNotice.id}>
                      <header className={styles.articleHeader}>
                        <div>
                          <div className={styles.articleKicker}>
                            <span className={styles.noticeTag}>{activeNotice.tag}</span>
                            <span>{activeNotice.date}</span>
                          </div>
                          <h3 className={styles.articleTitle}>{en && activeNotice.titleEn ? activeNotice.titleEn : activeNotice.title}</h3>
                          <p className={styles.articleSub}>{en && activeNotice.summaryEn ? activeNotice.summaryEn : activeNotice.summary}</p>
                        </div>
                      </header>
                      <MarkdownView
                        text={resolveKeys(en && activeNotice.bodyEn ? activeNotice.bodyEn : activeNotice.body)}
                        onOpenEntry={openEntry}
                        onOpenGuide={openGuide}
                        en={en}
                      />
                    </article>
                  ) : null}
                </div>
              </div>

              {noticeSub !== 'hotkeys' && noticeSub !== 'matrix' && activeNotice && (activeNotice.docId || activeNotice.guideId) && (
                <footer className={styles.actionBar}>
                  <div className={styles.actionGroup}>
                    {activeNotice.docId && (
                      <button type="button" className={styles.btnPrimary} onClick={() => openEntry(activeNotice.docId!)}>
                        {en ? 'Open related manual' : '查看相关手册'}
                      </button>
                    )}
                    {activeNotice.guideId && (
                      <button type="button" className={styles.btnSecondary} onClick={() => openGuide(activeNotice.guideId!)}>
                        {en ? 'Open deployment guide' : '查看部署指南'}
                      </button>
                    )}
                  </div>
                </footer>
              )}
            </section>
          </div>
        )}
      </div>

      {mode === 'web' && (
        <footer className={styles.webFoot}>
          <span>AGENTIC COMPLEX // ENDFIELD-INSPIRED TERMINAL CODEX</span>
          <div style={{ display: 'flex', gap: 14 }}>
            <a href="./llms-full.txt" target="_blank" rel="noreferrer">
              llms-full.txt
            </a>
            <a href="./manifest.json" target="_blank" rel="noreferrer">
              manifest.json
            </a>
            <a href={ids.urls.update_repo} target="_blank" rel="noreferrer">
              GitHub
            </a>
          </div>
        </footer>
      )}

      <SearchModal
        open={searchOpen}
        codex={codex}
        en={en}
        onClose={() => setSearchOpen(false)}
        onSelect={(hit) => jumpTab(hit.tab, hit)}
      />
    </div>
  );
}
