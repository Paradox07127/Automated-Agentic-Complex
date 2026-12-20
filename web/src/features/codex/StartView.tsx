import { useState } from 'react';
import type { NavTarget } from '../../shell/nav';
import { ConceptDiagram } from './Schematics';
import type { CodexTab } from './types';
import styles from './CodexShell.module.css';

export interface StartViewProps {
  mode: 'embedded' | 'web';
  en: boolean;
  os: 'mac' | 'win';
  activeSection?: string;
  onJumpTab: (tab: CodexTab, opts?: { entryId?: string; guideId?: string; section?: string }) => void;
  onNavigate?: (target: NavTarget) => void;
  onStartTour?: (tourId: string) => void;
  onAskCharacter?: (prompt: string) => void;
  onReplayOnboarding?: () => void;
  onReplayPageTour?: () => void;
}

type ModelPath = 'cloud' | 'ollama' | 'external';

export function StartView({
  mode,
  en,
  os,
  activeSection,
  onJumpTab,
  onNavigate,
  onStartTour,
  onAskCharacter,
  onReplayOnboarding,
  onReplayPageTour,
}: StartViewProps) {
  const [section, setSection] = useState<'overview' | 'quickstart' | 'concepts'>(
    activeSection === 'quickstart' || activeSection === 'concepts' ? activeSection : 'overview',
  );
  const [modelPath, setModelPath] = useState<ModelPath>('cloud');
  const [copiedCmd, setCopiedCmd] = useState<string | null>(null);

  const ptt = os === 'win' ? '右侧 Ctrl' : '右侧 Option';
  const pttEn = os === 'win' ? 'Right Ctrl' : 'Right Option';
  const quickKey = os === 'win' ? 'Ctrl+Alt+Space' : '⌃⌥Space';
  const wheelKey = os === 'win' ? 'Ctrl+Alt+R' : '⌃⌥R';
  const cmdk = os === 'win' ? 'Ctrl+K' : '⌘K';

  const copy = (id: string, text: string) => {
    void navigator.clipboard?.writeText(text).then(() => {
      setCopiedCmd(id);
      window.setTimeout(() => setCopiedCmd(null), 1500);
    });
  };

  return (
    <div className={styles.splitThree}>
      {/* Left navigation rail */}
      <aside className={styles.sidebar} aria-label={en ? 'Getting Started' : '入门导航'}>
        <div className={styles.sideGroup}>
          <div className={styles.sideGroupHead}>
            <span>// GETTING STARTED</span>
            <span>03</span>
          </div>
          {(
            [
              ['overview', '01', en ? 'Overview' : '产品概览与全景'],
              ['quickstart', '02', en ? '5-Min Quickstart' : '5 分钟快速开始'],
              ['concepts', '03', en ? 'Core Concepts' : '核心概念与边界'],
            ] as const
          ).map(([id, num, label]) => (
            <button
              key={id}
              type="button"
              className={styles.sideItem}
              aria-current={section === id ? 'true' : undefined}
              onClick={() => setSection(id)}
            >
              <span className={styles.sideItemTitle}>
                <span className={styles.sideNum}>{num}</span> {label}
              </span>
            </button>
          ))}
        </div>

        <div className={styles.sideGroup}>
          <div className={styles.sideGroupHead}>
            <span>// NEXT TRACKS</span>
          </div>
          <button type="button" className={styles.sideItem} onClick={() => onJumpTab('showcase')}>
            <span className={styles.sideItemTitle}>{en ? 'Feature Showcase (15)' : '功能图鉴（全部 15 项）'}</span>
          </button>
          <button type="button" className={styles.sideItem} onClick={() => onJumpTab('manual', { entryId: 'ai-chat' })}>
            <span className={styles.sideItemTitle}>{en ? 'Feature Manual (42)' : '功能详解说明书'}</span>
          </button>
          <button type="button" className={styles.sideItem} onClick={() => onJumpTab('guides', { guideId: 'local-models' })}>
            <span className={styles.sideItemTitle}>{en ? 'Local Models & Deploy' : '本地模型与服务部署'}</span>
          </button>
          <button type="button" className={styles.sideItem} onClick={() => onJumpTab('notice', { section: 'hotkeys' })}>
            <span className={styles.sideItemTitle}>{en ? 'Shortcuts & Matrix' : '快捷键与权限速查'}</span>
          </button>
        </div>
      </aside>

      {/* Center readable prose column */}
      <section className={styles.readerWrap}>
        <div className={styles.readerScroll}>
          <div className={styles.proseColumn} key={section}>
            {section === 'overview' && (
              <article className={styles.fadeEnter}>
                <div className={styles.breadcrumb}>
                  <span>{en ? 'Getting Started' : '快速开始'}</span>
                  <span aria-hidden="true">/</span>
                  <strong>{en ? 'Overview' : '产品概览'}</strong>
                </div>

                <div className={styles.overviewHero}>
                  <div className={styles.heroKicker}>AGENTIC COMPLEX // DESKTOP COMPANION TERMINAL</div>
                  <h1 className={styles.pageTitle}>
                    {en
                      ? 'A calm, local-first 3D companion that grows with what you turn on'
                      : '轻量、本机优先的桌面 3D 角色陪伴——按需解锁每一项能力'}
                  </h1>
                  <p className={styles.pageLead}>
                    {en
                      ? 'Start with natural chat, lip-synced voice, and window play. Expand into screen reading, live collaboration, desktop card games, MMD dance, or external coding agents—only when you need them.'
                      : '默认保持轻量：开箱即享角色互动、日常对话、本机语音与舞蹈。需要时再按需开启屏幕识读、实时协作、打牌或接管 Claude Code / Codex，关闭的能力不做任何后台运行。'}
                  </p>
                  <div className={styles.heroActions}>
                    <button type="button" className={styles.btnPrimary} onClick={() => setSection('quickstart')}>
                      {en ? '5-Min Quickstart →' : '5 分钟快速开始 →'}
                    </button>
                    <button type="button" className={styles.btnSecondary} onClick={() => onJumpTab('showcase')}>
                      {en ? 'Browse 15 Capabilities' : '浏览 15 项能力图鉴'}
                    </button>
                    {mode === 'embedded' && onAskCharacter && (
                      <button
                        type="button"
                        className={styles.btnSecondary}
                        onClick={() => onAskCharacter(en ? 'Introduce what you can do and check what is ready on my setup.' : '介绍一下你现在有哪些功能，并帮我看看当前配置哪些已经就绪？')}
                      >
                        {en ? 'Ask her directly' : '直接让角色带你逛'}
                      </button>
                    )}
                  </div>
                </div>

                <figure className={styles.diagramBox}>
                  <ConceptDiagram kind="arch" en={en} />
                  <figcaption className={styles.diagramCap}>
                    {en
                      ? 'FIG 01 // Native Metal/Vulkan 3D stage + local agentd brain + optional cloud/local models & services'
                      : '图 01 // 原生 Metal / Vulkan 3D 渲染 + 本机 agentd 记忆与语音中枢 + 按需连接云端或本地模型'}
                  </figcaption>
                </figure>

                <h3 className={styles.mdH2}>
                  <span className={styles.mdHMark}>//</span>
                  {en ? 'Choose Your Starting Point' : '按你想做的事，选一条最短路径'}
                </h3>

                <div className={styles.pathGrid}>
                  <button type="button" className={styles.pathCard} onClick={() => setSection('quickstart')}>
                    <span className={styles.pathCode}>PATH 01 · 5 MIN</span>
                    <strong>{en ? 'First-time Setup & Chat' : '第一次上手：对话 + 语音'}</strong>
                    <span>{en ? 'Import a character, connect a model or Ollama, hear her speak.' : '导入角色包、连上第一个模型、开启本机 Breeze 语音。'}</span>
                  </button>
                  <button type="button" className={styles.pathCard} onClick={() => onJumpTab('guides', { guideId: 'local-models' })}>
                    <span className={styles.pathCode}>PATH 02 · LOCAL</span>
                    <strong>{en ? 'Zero-Cost Local Models' : '免云端费用：接本地 Ollama'}</strong>
                    <span>{en ? 'Use Ollama / LM Studio one-click presets or reuse Claude Code.' : '一键填入本机 Ollama / LM Studio，或直接复用 Claude Code / Codex。'}</span>
                  </button>
                  <button type="button" className={styles.pathCard} onClick={() => onJumpTab('manual', { entryId: 'screen-reading' })}>
                    <span className={styles.pathCode}>PATH 03 · SCREEN</span>
                    <strong>{en ? 'Look & Guide On Screen' : '让她看屏幕、指着一步步教'}</strong>
                    <span>{en ? 'On-demand screen reading, live collaboration, and privacy exclusions.' : '按键识屏、画框指引、实时桌面协作与隐私排除名单。'}</span>
                  </button>
                  <button type="button" className={styles.pathCard} onClick={() => onJumpTab('manual', { entryId: 'mmd' })}>
                    <span className={styles.pathCode}>PATH 04 · FUN</span>
                    <strong>{en ? 'Dance, Outfits & Card Game' : '零配置玩法：跳舞、换装、打牌'}</strong>
                    <span>{en ? 'Drag & drop VMD/MMD dances or start a 21-point tabletop match.' : '直接拖入 VMD/MMD 开跳，或展开实景 21 点牌桌对局。'}</span>
                  </button>
                </div>

                {mode === 'embedded' && (onReplayPageTour || onReplayOnboarding) && (
                  <div className={styles.callout} data-tone="tip">
                    <div className={styles.calloutHead}>{en ? 'IN-APP SHORTCUTS' : '应用内快捷操作'}</div>
                    <div className={styles.calloutBody}>
                      <p>
                        {en
                          ? 'Need a visual walkthrough of the current page or want to rerun the initial wizard?'
                          : '想重看当前页面的高亮导览，或重新运行首次设置向导？'}
                      </p>
                      <div className={styles.actionGroup} style={{ marginTop: 8 }}>
                        {onReplayPageTour && (
                          <button type="button" className={`${styles.btnSecondary} ${styles.btnSm}`} onClick={onReplayPageTour}>
                            {en ? 'Replay page tour' : '重看本页导览'}
                          </button>
                        )}
                        {onReplayOnboarding && (
                          <button type="button" className={`${styles.btnSecondary} ${styles.btnSm}`} onClick={onReplayOnboarding}>
                            {en ? 'Rerun first-time setup' : '重新运行首次设置'}
                          </button>
                        )}
                      </div>
                    </div>
                  </div>
                )}

                <div className={styles.prevNext}>
                  <span />
                  <button type="button" className={styles.prevNextBtn} onClick={() => setSection('quickstart')}>
                    <span className={styles.prevNextMeta}>{en ? 'NEXT →' : '下一篇 →'}</span>
                    <strong>{en ? '5-Minute Quickstart' : '5 分钟快速开始'}</strong>
                  </button>
                </div>
              </article>
            )}

            {section === 'quickstart' && (
              <article className={styles.fadeEnter}>
                <div className={styles.breadcrumb}>
                  <span>{en ? 'Getting Started' : '快速开始'}</span>
                  <span aria-hidden="true">/</span>
                  <strong>{en ? '5-Minute Quickstart' : '5 分钟快速开始'}</strong>
                </div>

                <h1 className={styles.pageTitle}>{en ? 'Up and Running in 5 Minutes' : '5 分钟快速开始'}</h1>
                <p className={styles.pageLead}>
                  {en
                    ? `Showing controls for ${os === 'win' ? 'Windows' : 'macOS'} (switch OS anytime in the top bar).`
                    : `当前展示 ${os === 'win' ? 'Windows' : 'macOS'} 按键与路径（可在右上角随时切换系统）。`}
                </p>

                {/* Step 1 */}
                <div className={styles.stepCard} id="qs-step-1">
                  <div className={styles.stepNum}>01</div>
                  <div className={styles.stepContent}>
                    <h4>{en ? 'Import your first Operator Pack (.acchar)' : '导入第一个角色包（.acchar）'}</h4>
                    <p>
                      {en
                        ? 'The app ships without bundled characters. During First-time Setup (or anytime under Character › All Operators › Manage), pick one or more .acchar character packs.'
                        : '安装包本身不内置角色。在首次设置引导里（或随时在「角色 › 全部角色 › 管理」）选择你的 .acchar 角色包导入，点选即可出现在桌面。'}
                    </p>
                    {mode === 'embedded' && onStartTour && (
                      <button type="button" className={`${styles.btnSecondary} ${styles.btnSm}`} onClick={() => onStartTour('teach-import')}>
                        {en ? 'Walk me through import' : '带我走一遍导入'}
                      </button>
                    )}
                  </div>
                </div>

                {/* Step 2 with interactive 3-way tab */}
                <div className={styles.stepCard} id="qs-step-2">
                  <div className={styles.stepNum}>02</div>
                  <div className={styles.stepContent}>
                    <h4>{en ? 'Connect an AI Engine (Pick 1 of 3)' : '连接一个 AI 引擎（三选一）'}</h4>
                    <div className={styles.miniTabs} role="tablist">
                      {(
                        [
                          ['cloud', en ? 'Cloud API / ChatGPT' : '云端 API / ChatGPT'],
                          ['ollama', en ? 'Local Ollama (Free)' : '本地 Ollama（免额度）'],
                          ['external', en ? 'Claude Code / Codex' : '复用 Claude Code / Codex'],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          role="tab"
                          aria-selected={modelPath === id}
                          className={styles.miniTab}
                          onClick={() => setModelPath(id)}
                        >
                          {label}
                        </button>
                      ))}
                    </div>

                    {modelPath === 'cloud' && (
                      <div className={styles.miniTabPane}>
                        <p>
                          {en
                            ? 'Open Settings › AI Engine, keep the built-in Pi kernel, choose ChatGPT OAuth or your API provider (OpenAI, Anthropic, DeepSeek, etc.), save your key (stored in OS Keychain / DPAPI), pick a model, and click Test Connection.'
                            : '打开「设置 › AI 引擎」，保持默认的内置 Pi 内核，选择 ChatGPT 账号登录或任意云端服务商填入 API Key（加密存入系统钥匙串/凭据库），选好模型点「测试连接」通过即可。'}
                        </p>
                      </div>
                    )}

                    {modelPath === 'ollama' && (
                      <div className={styles.miniTabPane}>
                        <p>
                          {en
                            ? 'Pull a tool-capable model in Ollama, then click the one-click "Ollama" preset under Settings › AI Engine › Compatible API:'
                            : '先在终端拉取支持工具调用的模型，然后在「设置 › AI 引擎 › 兼容 API」直接点「填入 Ollama」一键预设并应用：'}
                        </p>
                        <div className={styles.codeBlock}>
                          <div className={styles.codeHead}>
                            <span className={styles.codeLang}>SHELL</span>
                            <button type="button" className={styles.copyMini} onClick={() => copy('ollama', 'ollama pull qwen2.5:14b\nollama serve')}>
                              {copiedCmd === 'ollama' ? (en ? 'COPIED ✓' : '已复制 ✓') : en ? 'COPY' : '复制'}
                            </button>
                          </div>
                          <pre className={styles.codePre}>
                            <code>{'ollama pull qwen2.5:14b\nollama serve'}</code>
                          </pre>
                        </div>
                      </div>
                    )}

                    {modelPath === 'external' && (
                      <div className={styles.miniTabPane}>
                        <p>
                          {en
                            ? 'Already signed in to Claude Code or Codex locally? Go to Settings › AI Engine › Step ① Switch Kernel, select it and apply—no separate API key needed.'
                            : '如果电脑上已经安装并登录了 Claude Code 或 Codex，在「设置 › AI 引擎」第 ① 步点「更换内核」选中并应用即可，直接复用已有账号额度。'}
                        </p>
                      </div>
                    )}

                    <div className={styles.actionGroup} style={{ marginTop: 8 }}>
                      {mode === 'embedded' && onNavigate && (
                        <button
                          type="button"
                          className={`${styles.btnPrimary} ${styles.btnSm}`}
                          onClick={() => onNavigate({ page: 'settings', group: 'kernel', item: 'svc' })}
                        >
                          {en ? 'Open AI Engine' : '前往 AI 引擎设置'}
                        </button>
                      )}
                      {mode === 'embedded' && onStartTour && (
                        <button type="button" className={`${styles.btnSecondary} ${styles.btnSm}`} onClick={() => onStartTour('teach-model')}>
                          {en ? 'Guided walkthrough' : '带我走一遍'}
                        </button>
                      )}
                    </div>
                  </div>
                </div>

                {/* Step 3 */}
                <div className={styles.stepCard} id="qs-step-3">
                  <div className={styles.stepNum}>03</div>
                  <div className={styles.stepContent}>
                    <h4>{en ? 'Say your first line (Text or Voice)' : '开始第一句对话（打字或语音）'}</h4>
                    <p>
                      {en
                        ? `Press ${quickKey} anywhere for Quick Input, or hold ${pttEn} to speak. Built-in Breeze voice runs locally after a one-time ~3.6 GB model download (or local .gguf import) in Features › Voice (on slower machines Voice starts off by default).`
                        : `随时按 ${quickKey} 唤出快速输入，或按住 ${ptt} 直接说话。默认内置本机 Breeze 语音，在「功能 › 语音」点一次下载（约 3.6 GB）或导入本地 .gguf 即可发声（注：性能较慢的机器首次启动会默认关闭语音，可随时手动开启）。`}
                    </p>
                    <div className={styles.callout} data-tone="tip">
                      <div className={styles.calloutHead}>{en ? 'TRY ASKING HER' : '试试直接问她'}</div>
                      <div className={styles.calloutBody}>
                        <p>
                          {en
                            ? '"What else can you do?" · "Help me turn on screen reading" · "Why is there no voice?"'
                            : '「你还能干嘛？」「帮我开启屏幕识读」「怎么接本地 Ollama？」「刚刚为什么没声音？」——她会自己查文档和状态，并给出可点击的直达按钮。'}
                        </p>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Step 4 */}
                <div className={styles.stepCard} id="qs-step-4">
                  <div className={styles.stepNum}>04</div>
                  <div className={styles.stepContent}>
                    <h4>{en ? 'Explore on your own terms' : '按需探索更多能力'}</h4>
                    <p>
                      {en
                        ? `Right-click her (or press ${wheelKey}) to open the Quick Wheel, press ${cmdk} to search any page, feature or manual entry, or open Features to inspect the 15-node skill tree.`
                        : `右键桌面角色（或按 ${wheelKey}）打开快捷轮盘；在主控台按 ${cmdk} 搜任意功能或手册；或打开「功能」技能树查看全部 15 个独立模块。`}
                    </p>
                  </div>
                </div>

                <div className={styles.prevNext}>
                  <button type="button" className={styles.prevNextBtn} onClick={() => setSection('overview')}>
                    <span className={styles.prevNextMeta}>{en ? '← PREVIOUS' : '← 上一篇'}</span>
                    <strong>{en ? 'Overview' : '产品概览'}</strong>
                  </button>
                  <button type="button" className={styles.prevNextBtn} onClick={() => setSection('concepts')}>
                    <span className={styles.prevNextMeta}>{en ? 'NEXT →' : '下一篇 →'}</span>
                    <strong>{en ? 'Core Concepts' : '核心概念与边界'}</strong>
                  </button>
                </div>
              </article>
            )}

            {section === 'concepts' && (
              <article className={styles.fadeEnter}>
                <div className={styles.breadcrumb}>
                  <span>{en ? 'Getting Started' : '快速开始'}</span>
                  <span aria-hidden="true">/</span>
                  <strong>{en ? 'Core Concepts' : '核心概念'}</strong>
                </div>

                <h1 className={styles.pageTitle}>{en ? 'Core Concepts & Design Philosophy' : '核心概念与安全边界'}</h1>
                <p className={styles.pageLead}>
                  {en
                    ? 'Three visual diagrams that make the entire app click in under two minutes.'
                    : '花两分钟看懂这 3 张图，不用背菜单位置也能顺手用好所有功能。'}
                </p>

                <h3 className={styles.mdH2} id="cc-desktop">
                  <span className={styles.mdHMark}>//</span>
                  {en ? '1. Three-Layer Desktop Controls' : '1. 桌面三层交互分工'}
                </h3>
                <p className={styles.mdP}>
                  {en
                    ? 'You never need to memorize 8 shortcuts. Everyday actions live right beside the character when you hover, richer activities live in the right-click Quick Wheel, and configuration lives in the main window.'
                    : '普通用户完全不用背快捷键：高频操作悬停在她身边就有，玩法类功能全在右键轮盘，配置和管理集中在主窗口和托盘。'}
                </p>
                <figure className={styles.diagramBox}>
                  <ConceptDiagram kind="desktop" en={en} />
                </figure>

                <h3 className={styles.mdH2} id="cc-engine">
                  <span className={styles.mdHMark}>//</span>
                  {en ? '2. AI Engine & Voice Choices' : '2. AI 引擎与语音选型'}
                </h3>
                <p className={styles.mdP}>
                  {en
                    ? 'AI models and external kernels are global (shared across characters), while 3D models, outfits, motions, and voicepacks belong to each character. You can run 100% locally with Ollama + Breeze voice.'
                    : 'AI 模型和外部内核是全局共享的，而外观、动作、人设和声线随每个角色走。你可以纯本机运行（Ollama + 内置 Breeze 语音），也可以接云端模型或复用你已登录的 Claude Code / Codex。'}
                </p>
                <figure className={styles.diagramBox}>
                  <ConceptDiagram kind="engine" en={en} />
                </figure>

                <h3 className={styles.mdH2} id="cc-privacy">
                  <span className={styles.mdHMark}>//</span>
                  {en ? '3. Privacy & Local-First Safety' : '3. 隐私边界与本机优先'}
                </h3>
                <p className={styles.mdP}>
                  {en
                    ? 'All conversation history, memory, and activity timelines live in local SQLite on your machine. Disabled plug-ins and hidden characters run zero background polling and make zero model calls.'
                    : '对话记录、记忆档案与活动时间线全部存在本机 SQLite。关闭的功能和隐藏角色时不轮询、不调模型；密码框永不读取；涉及改配置或敏感操作必须经过你的确认卡。'}
                </p>
                <figure className={styles.diagramBox}>
                  <ConceptDiagram kind="privacy" en={en} />
                </figure>

                <div className={styles.prevNext}>
                  <button type="button" className={styles.prevNextBtn} onClick={() => setSection('quickstart')}>
                    <span className={styles.prevNextMeta}>{en ? '← PREVIOUS' : '← 上一篇'}</span>
                    <strong>{en ? '5-Minute Quickstart' : '5 分钟快速开始'}</strong>
                  </button>
                  <button type="button" className={styles.prevNextBtn} onClick={() => onJumpTab('showcase')}>
                    <span className={styles.prevNextMeta}>{en ? 'NEXT TRACK →' : '下一分区 →'}</span>
                    <strong>{en ? 'Feature Showcase (15)' : '浏览 15 项能力图鉴'}</strong>
                  </button>
                </div>
              </article>
            )}
          </div>
        </div>
      </section>

      {/* Right On-This-Page TOC */}
      <aside className={styles.tocRail} aria-label={en ? 'On this page' : '本页目录'}>
        <div className={styles.tocHead}>ON THIS PAGE</div>
        {section === 'overview' && (
          <>
            <button type="button" className={styles.tocItem} onClick={() => setSection('overview')}>
              {en ? 'Architecture Topology' : '系统全景架构'}
            </button>
            <button type="button" className={styles.tocItem} onClick={() => setSection('quickstart')}>
              {en ? '5-Min Quickstart' : '5 分钟快速开始'}
            </button>
            <button type="button" className={styles.tocItem} onClick={() => setSection('concepts')}>
              {en ? 'Core Concepts' : '核心概念与安全边界'}
            </button>
          </>
        )}
        {section === 'quickstart' && (
          <>
            {([
              ['qs-step-1', en ? '01 Import Character' : '01 导入角色包'],
              ['qs-step-2', en ? '02 Connect AI Engine' : '02 连接 AI 引擎'],
              ['qs-step-3', en ? '03 First Chat & Voice' : '03 第一句对话与语音'],
              ['qs-step-4', en ? '04 Explore More' : '04 按需探索更多'],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={styles.tocItem}
                onClick={() => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
              >
                {label}
              </button>
            ))}
          </>
        )}
        {section === 'concepts' && (
          <>
            {([
              ['cc-desktop', en ? '1. Desktop 3-Layer Controls' : '1. 桌面三层交互'],
              ['cc-engine', en ? '2. AI Engine & Voice' : '2. AI 引擎与语音选型'],
              ['cc-privacy', en ? '3. Privacy & Safety' : '3. 隐私与安全边界'],
            ] as const).map(([id, label]) => (
              <button
                key={id}
                type="button"
                className={styles.tocItem}
                onClick={() => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
              >
                {label}
              </button>
            ))}
          </>
        )}
      </aside>
    </div>
  );
}
