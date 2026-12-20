// Unified Codex data layer: single source of truth reading directly from docs/manual, docs/guides, docs/troubleshooting.md,
// and protocol/plugins/plugins.generated.mts. Powers both the standalone GitHub Pages site and the App's embedded Game Notice Modal.
import manualIndex from '../../../../docs/manual/index.json' with { type: 'json' };
import { PLUGINS } from '../../../../protocol/plugins/plugins.generated.mts';
import type { NavTarget } from '../../shell/nav';
import type { PluginId } from '../../shell/plugins';
import type {
  CodexEntry,
  CodexGoal,
  CodexGroup,
  CodexGuide,
  CodexNotice,
  CodexRemoteBundle,
  CodexShowcaseItem,
  SetupTier,
} from './types';

import ttsGuideZh from '../../../../docs/guides/tts-deploy.md?raw';
import ttsGuideEn from '../../../../docs/guides/tts-deploy.en.md?raw';
import motionGuideZh from '../../../../docs/guides/motion-import.md?raw';
import motionGuideEn from '../../../../docs/guides/motion-import.en.md?raw';
import extGuideZh from '../../../../docs/guides/browser-extension.md?raw';
import extGuideEn from '../../../../docs/guides/browser-extension.en.md?raw';

const MANUAL_KEYS = new Set(['id', 'group', 'title', 'order', 'plugin', 'target', 'tour', 'related']);

const GROUP_EN: Record<string, string> = {
  her: 'Meet Her',
  basics: 'Basics',
  talk: 'Chat & Voice',
  character: 'Character & Looks',
  sense: 'Screen & Briefs',
  tasks: 'Tasks & Agents',
  look: 'Visuals & Behavior',
  privacy: 'Privacy & Data',
  trouble: 'Troubleshooting',
};

interface ManualSource {
  file: string;
  head: Record<string, string>;
  body: string;
}

function parseManual(file: string, text: string): ManualSource {
  const lines = text.split('\n');
  if (lines[0] !== '---') throw new Error(`${file}: does not start with ---`);
  const end = lines.indexOf('---', 1);
  if (end < 0) throw new Error(`${file}: no closing ---`);
  const head: Record<string, string> = {};
  for (const line of lines.slice(1, end)) {
    const m = /^([a-z]+): (.+)$/.exec(line);
    if (!m) throw new Error(`${file}: head line is not key: value: ${line}`);
    const key = m[1]!;
    if (!MANUAL_KEYS.has(key)) throw new Error(`${file}: unknown key ${key}`);
    if (key in head) throw new Error(`${file}: key ${key} twice`);
    head[key] = m[2]!.trim();
  }
  return { file, head, body: lines.slice(end + 1).join('\n') };
}

export const CODEX_GROUPS: readonly CodexGroup[] = manualIndex.groups.map((g) => ({
  ...g,
  labelEn: GROUP_EN[g.id] ?? g.label,
}));

const manualFiles = import.meta.glob<string>('../../../../docs/manual/*/*.md', {
  query: '?raw',
  import: 'default',
  eager: true,
});

function entryOf({ head, body }: ManualSource): CodexEntry {
  return {
    id: head.id!,
    group: head.group!,
    title: head.title!,
    order: Number(head.order),
    ...(head.plugin ? { plugin: head.plugin as PluginId } : {}),
    ...(head.target ? { target: JSON.parse(head.target) as NavTarget } : {}),
    ...(head.tour ? { tour: head.tour } : {}),
    related: (head.related ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    body: body.trim(),
  };
}

const groupAt = (id: string) => CODEX_GROUPS.findIndex((g) => g.id === id);

export const BUILTIN_ENTRIES: readonly CodexEntry[] = Object.entries(manualFiles)
  .map(([path, text]) => entryOf(parseManual(path.slice(path.indexOf('docs/manual/') + 'docs/manual/'.length), text)))
  .sort((a, b) => groupAt(a.group) - groupAt(b.group) || a.order - b.order);

const LOCAL_MODEL_GUIDE_ZH = `# 本地模型与主流接口快速接入

不想每次对话都消耗云端额度，或希望在局域网 / 本机离线推理？应用自带的 Pi 内核原生兼容 **Ollama**、**LM Studio** 及所有 OpenAI 兼容接口。

## 硬件建议

- **轻量日常陪聊（7B–9B 量化模型）**：16 GB 统一内存（Apple Silicon）或 8 GB 显存独立显卡。
- **看屏幕 + 工具调用 + 复杂规划（14B–32B）**：32 GB 统一内存或 16–24 GB 显存。

## 方式一：Ollama（推荐，2 分钟完成）

1. 前往 [ollama.com](https://ollama.com) 安装 Ollama。
2. 在终端拉取并启动支持工具调用的模型：

\`\`\`bash
ollama pull qwen2.5:14b
ollama serve
\`\`\`

3. 打开应用 **「设置 › AI 引擎」**，在第 ② 步「模型提供方」选择 **兼容 API**，点击预设按钮 **「填入 Ollama」**（地址自动填为 \`http://127.0.0.1:11434/v1\`，认证自动切为「本机免密钥」）。
4. 点击 **「刷新列表」** 选中模型，点 **「测试连接」** 通过后保存即可。

## 方式二：LM Studio

1. 在 LM Studio 中下载模型后，切换到左侧 **Local Server** 页签，点击 **Start Server**（默认端口 \`1234\`）。
2. 在 **「设置 › AI 引擎」** 选择 **兼容 API**，点击 **「填入 LM Studio」**（\`http://127.0.0.1:1234/v1\`），刷新并选中模型后测试通过即可。

## 方式三：直接复用你已有的 Claude Code / Codex

如果你本机已经安装并登录了 **Claude Code** 或 **Codex**，无需单独填 API Key：
1. 进入 **「设置 › AI 引擎」**，在第 ① 步点 **「更换内核」**。
2. 选择对应的外部内核并应用，系统会自动检测是否已安装和已登录。`;

const LOCAL_MODEL_GUIDE_EN = `# Local Models & OpenAI-Compatible API Setup

Prefer local inference or your own gateway without cloud API billing? The built-in Pi kernel works directly with **Ollama**, **LM Studio**, and any OpenAI-compatible endpoint.

## Hardware Baseline

- **Everyday chat (7B–9B quantized)**: 16 GB unified memory (Apple Silicon) or 8 GB VRAM GPU.
- **Screen reading & tool calling (14B–32B)**: 32 GB unified memory or 16–24 GB VRAM GPU.

## Option 1: Ollama (Recommended, ~2 min)

1. Install Ollama from [ollama.com](https://ollama.com).
2. Pull a tool-capable model and start the local server:

\`\`\`bash
ollama pull qwen2.5:14b
ollama serve
\`\`\`

3. Open **Settings › AI Engine**, choose **Compatible API** in Step ②, and click the **Ollama** quick preset (\`http://127.0.0.1:11434/v1\`, local keyless mode).
4. Click **Refresh List**, select the model, run **Test Connection**, and apply.

## Option 2: LM Studio

1. Load a model in LM Studio and start **Local Server** on default port \`1234\`.
2. Pick **Compatible API** in **Settings › AI Engine**, click the **LM Studio** quick preset (\`http://127.0.0.1:1234/v1\`), refresh models, and test.

## Option 3: Reuse Existing Claude Code / Codex

If Claude Code or Codex is already installed and signed in on your machine, switch the kernel in Step ① of **Settings › AI Engine**—no extra API key required.`;

export const BUILTIN_GUIDES: readonly CodexGuide[] = [
  {
    id: 'local-models',
    code: 'DEP-01',
    title: '本地模型与外部内核快速接入',
    titleEn: 'Local Models & External Kernels',
    subtitle: 'Ollama / LM Studio 一键预设，或直接复用 Claude Code / Codex',
    subtitleEn: 'Ollama / LM Studio one-click presets, or reuse Claude Code / Codex',
    tier: 'account',
    hardware: '16 GB 内存 / 8 GB 显存起（7B+ 本地模型）',
    hardwareEn: '16 GB RAM / 8 GB VRAM+ for 7B+ local models',
    bodyZh: LOCAL_MODEL_GUIDE_ZH,
    bodyEn: LOCAL_MODEL_GUIDE_EN,
    target: { page: 'settings', group: 'kernel', item: 'svc' },
    tour: 'teach-model',
  },
  {
    id: 'tts-deploy',
    code: 'DEP-02',
    title: '语音服务部署与声线微调指南',
    titleEn: 'Voice Service Deployment & Voicepacks',
    subtitle: '自建 GPT-SoVITS 口型同步服务、声线包上传与直连/SSH 接入',
    subtitleEn: 'Self-hosted GPT-SoVITS lip-sync service, voicepacks, and SSH/LAN connection',
    tier: 'self_host',
    hardware: '独立显卡（8 GB+ VRAM，推荐 CUDA）或使用内置本机 Breeze 引擎',
    hardwareEn: 'Dedicated GPU (8 GB+ VRAM, CUDA) or use the built-in local Breeze engine',
    bodyZh: ttsGuideZh.trim(),
    bodyEn: ttsGuideEn.trim(),
    target: { page: 'features', item: 'voiceProvider' },
    tour: 'teach-voice',
  },
  {
    id: 'motion-import',
    code: 'DEP-03',
    title: '外部动作、舞蹈工程与 MMD 导入',
    titleEn: 'External Motions & MMD Dance Import',
    subtitle: 'VMD / BVH / glTF / VRMA / FBX 重定向与整包舞蹈舞台播放',
    subtitleEn: 'VMD, BVH, glTF, VRMA, FBX retargeting and full MMD stage playback',
    tier: 'ready',
    hardware: '无需额外部署；本机直接导入与重定向',
    hardwareEn: 'No extra server needed; imports and retargets locally',
    bodyZh: motionGuideZh.trim(),
    bodyEn: motionGuideEn.trim(),
    target: { page: 'character', pane: 'mmd' },
    tour: 'teach-dance',
  },
  {
    id: 'browser-extension',
    code: 'DEP-04',
    title: '浏览器扩展安装与隐私过滤',
    titleEn: 'Browser Extension & Privacy Rules',
    subtitle: '让角色知道你在浏览什么网页（可选正文），自带域名黑名单',
    subtitleEn: 'Share active tab context (optional page text) with built-in domain filtering',
    tier: 'ready',
    hardware: 'Chrome / Edge / Chromium 浏览器（MV3 扩展）',
    hardwareEn: 'Chrome, Edge, or Chromium browser (MV3 extension)',
    bodyZh: extGuideZh.trim(),
    bodyEn: extGuideEn.trim(),
    target: { page: 'features', item: 'plugins.screen_awareness' },
  },
];

export const BUILTIN_NOTICES: readonly CodexNotice[] = [
  {
    id: 'notice-welcome',
    tag: 'SYSTEM',
    date: '2026-12-20',
    title: '终端指南与角色自助配置上线',
    titleEn: 'Terminal Codex & Character Self-Guided Setup',
    summary: '不用翻遍设置页：直接问角色「你都会干嘛 / 帮我配置 XX / 为什么没声音」，她会自动查手册和状态并给出直达按钮。',
    summaryEn: 'No need to hunt through settings: ask the character what she can do, how to configure a feature, or why something failed—she checks live status and guides you step by step.',
    body:
      '## 三个最省心的用法\n\n' +
      '1. **直接问她**：在聊天里说「你还有哪些功能」「帮我开屏幕识读」「怎么接本地 Ollama」「刚刚为什么没声音」，她会直接查实时状态与文档，并在回复底部给出可点击的直达按钮。\n' +
      '2. **看「功能图鉴」**：上方切换到「功能图鉴」页签，所有 15 项能力按使用目标分组，一眼分清哪些开箱即用、哪些需要账号或自建服务。\n' +
      '3. **按 `⌘K` / `Ctrl+K` 全局直达**：输入「打牌」「跳舞」「声音」「Claude」「隐私」等任意自然语言关键词，直接跳转到对应功能或手册。',
    bodyEn:
      '## Three Effortless Ways to Explore\n\n' +
      '1. **Just ask her**: Ask "what else can you do?", "help me turn on screen reading", "how do I connect Ollama?", or "why is there no voice?"—she inspects live status and attaches clickable action buttons.\n' +
      '2. **Browse Feature Showcase**: Switch to the Showcase tab above to filter all 15 capabilities by goal and see setup requirements at a glance.\n' +
      '3. **Press `⌘K` / `Ctrl+K`**: Search in plain words ("card game", "dance", "voice", "Claude", "privacy") to jump straight to any guide or setting.',
    docId: 'ai-chat',
  },
  {
    id: 'notice-zero-deploy',
    tag: 'GUIDE',
    date: '2026-12-20',
    title: '新手必看：80% 的核心陪伴功能无需本地部署或微调',
    titleEn: 'Quick Note: 80% of Core Features Need Zero Local Deployment',
    summary: '日常对话、本机 Breeze 语音、角色换装、桌面互动、MMD 跳舞、21 点打牌、屏幕识读都不需要自己搭服务器。',
    summaryEn: 'Chat, built-in Breeze voice, outfits, desktop window play, MMD dance, card games, and screen reading work without hosting any external service.',
    body:
      '很多功能标有「需自建服务」（如文本生成动作、视频动捕、自建 GPT-SoVITS 声线训练），它们是面向有独立显卡且喜欢折腾的进阶玩法，**不开启完全不影响核心陪伴体验**。\n\n' +
      '- **零配置即用**：桌面触碰与窗沿互动、切换角色与外观、导入 MMD 舞蹈、和她打 21 点。\n' +
      '- **只需一个模型账号（或本机 Ollama）**：AI 对话、自动记忆、屏幕识读与「指着教」、派发任务、每日简报。\n' +
      '- **开箱本机语音**：默认 Breeze 语音在首次使用时自动下载底模，无需自己部署服务器。',
    bodyEn:
      'Features marked **Self-Hosted** (motion generation, video mocap, custom GPT-SoVITS training) are optional advanced extensions—**leaving them off does not affect core companionship**.\n\n' +
      '- **Ready out of the box**: Desktop touch & window play, character/outfit switching, MMD dance playback, 21-point card game.\n' +
      '- **Model account (or local Ollama) only**: AI chat, memory, screen reading & pointer guidance, tasks, daily briefs.\n' +
      '- **Built-in local voice**: Breeze downloads its base model automatically on first use.',
    guideId: 'local-models',
  },
];

interface ShowcaseMeta {
  code: string;
  goal: Exclude<CodexGoal, 'all'>;
  docId: string;
  guideId?: string;
  tour?: string;
  target: NavTarget;
  title: string;
  titleEn: string;
  tagline: string;
  taglineEn: string;
  triggers: readonly string[];
  triggersEn: readonly string[];
}

const SHOWCASE_META: Record<PluginId, ShowcaseMeta> = {
  light_ai: {
    code: 'CAP-01',
    goal: 'companion',
    docId: 'ai-chat',
    guideId: 'local-models',
    tour: 'teach-model',
    target: { page: 'features', item: 'plugins.light_ai' },
    title: 'AI 对话与长期记忆',
    titleEn: 'AI Chat & Memory',
    tagline: '和她随时聊天、记下你的偏好与约定、主动陪伴或陪你专注',
    taglineEn: 'Chat anytime, remember your preferences, and stay quietly by your side',
    triggers: ['打开对话页', '快速输入 {key:hk_quick}', '快捷轮盘 {key:hk_wheel}'],
    triggersEn: ['Chat page', 'Quick input {key:hk_quick}', 'Quick wheel {key:hk_wheel}'],
  },
  voice: {
    code: 'CAP-02',
    goal: 'companion',
    docId: 'voice',
    guideId: 'tts-deploy',
    tour: 'teach-voice',
    target: { page: 'features', item: 'plugins.voice' },
    title: '语音对话与本机声线',
    titleEn: 'Voice & Local Speech',
    tagline: '按住说话就能对话，她带口型同步开口回答（内置本机 Breeze，也支持自建语音）',
    taglineEn: 'Hold to talk with lip-synced voice replies via built-in Breeze or custom TTS',
    triggers: ['按住说话 {key:hk_ptt}', '对话页麦克风', '角色页声线试听'],
    triggersEn: ['Push-to-talk {key:hk_ptt}', 'Chat mic button', 'Character voice pane'],
  },
  dance: {
    code: 'CAP-03',
    goal: 'creative',
    docId: 'mmd',
    guideId: 'motion-import',
    tour: 'teach-dance',
    target: { page: 'character', pane: 'mmd' },
    title: '舞蹈与外部动作导入',
    titleEn: 'Dance & Motion Import',
    tagline: '导入 VMD / MMD 工程、BVH / VRMA / FBX，带衣物物理实时在桌面或舞台起舞',
    taglineEn: 'Import VMD/MMD, BVH, VRMA, or FBX with real-time garment physics',
    triggers: ['角色页 › 舞蹈', '直接拖入 VMD/音乐文件', '快捷轮盘'],
    triggersEn: ['Character › Dance', 'Drag & drop VMD/audio', 'Quick wheel'],
  },
  card_game: {
    code: 'CAP-04',
    goal: 'creative',
    docId: 'card-game',
    tour: 'teach-cardgame',
    target: { page: 'features', item: 'plugins.card_game' },
    title: '和她打 21 点牌局',
    titleEn: 'Desktop Card Game',
    tagline: '在桌面展开实景牌桌，与她一起玩带商店增强和道具的 21 点对局',
    taglineEn: 'Play an on-desktop 21-point tabletop match with shop upgrades and items',
    triggers: ['快捷轮盘 › 打牌', '在对话里说「陪我打一局牌」'],
    triggersEn: ['Quick wheel › Card game', 'Ask her to play a round'],
  },
  screen_reading: {
    code: 'CAP-05',
    goal: 'screen',
    docId: 'screen-reading',
    tour: 'teach-reading',
    target: { page: 'features', item: 'plugins.screen_reading' },
    title: '屏幕识读与指着教你',
    titleEn: 'Screen Reading & Pointer Guide',
    tagline: '只在你叫她看时读当前窗口或选中文字，并能在屏幕上画框指着一步步教你',
    taglineEn: 'Reads the current window on demand and highlights UI elements to guide you',
    triggers: ['屏幕识读 {key:hk_look}', '读选中文字 {key:hk_sel}', '按住说话问「这里怎么弄」'],
    triggersEn: ['Look at screen {key:hk_look}', 'Read selection {key:hk_sel}', 'Hold to talk & ask'],
  },
  screen_live: {
    code: 'CAP-06',
    goal: 'screen',
    docId: 'screen-live',
    tour: 'teach-live',
    target: { page: 'features', item: 'plugins.screen_live' },
    title: '实时桌面协作',
    titleEn: 'Live Desktop Collaboration',
    tagline: '连续看你的屏幕并实时语音互动，适合边做设计/文档/游戏边实时搭把手',
    taglineEn: 'Continuous live screen view with real-time duplex voice collaboration',
    triggers: ['快捷轮盘 › 实时协作', '对话里说「陪我一起看屏幕」'],
    triggersEn: ['Quick wheel › Live collab', 'Ask to watch your screen live'],
  },
  screen_awareness: {
    code: 'CAP-07',
    goal: 'screen',
    docId: 'screen-awareness',
    guideId: 'browser-extension',
    target: { page: 'features', item: 'plugins.screen_awareness' },
    title: '屏幕感知与专注节奏',
    titleEn: 'Screen Awareness',
    tagline: '本机低打扰感知你在忙什么，卡壳时轻声提醒，支持排除名单与隐私脱敏',
    taglineEn: 'Privacy-first local activity awareness with exclusion lists and redaction',
    triggers: ['记忆页 › 时间线', '隐私与数据 › 排除名单'],
    triggersEn: ['Memory › Timeline', 'Privacy › Exclusions'],
  },
  daily_brief: {
    code: 'CAP-08',
    goal: 'screen',
    docId: 'daily-brief',
    target: { page: 'features', item: 'plugins.daily_brief' },
    title: '每日简报与回顾',
    titleEn: 'Daily Brief',
    tagline: '把一天做过的事和待办整理成清晰时间段回顾，不再忘掉做到哪了',
    taglineEn: 'Summarizes your daily sessions, projects, and unfinished threads',
    triggers: ['主页底部 › 每日简报', '打开简报 {key:hk_page_overview}'],
    triggersEn: ['Home bottom bar › Daily Brief', 'Open brief {key:hk_page_overview}'],
  },
  personal_agent: {
    code: 'CAP-09',
    goal: 'screen',
    docId: 'dispatch-tasks',
    target: { page: 'features', item: 'plugins.personal_agent' },
    title: '派发后台任务与定时任务',
    titleEn: 'Background & Scheduled Tasks',
    tagline: '给她授权目录后，把整理文件、写报告、定时汇总等独立任务交给她后台完成',
    taglineEn: 'Delegate scoped file work, reports, and recurring schedules in background threads',
    triggers: ['任务页', '新建任务 {key:hk_new}', '把文件直接拖给她'],
    triggersEn: ['Tasks page', 'New task {key:hk_new}', 'Drag a file onto her'],
  },
  computer_use: {
    code: 'CAP-10',
    goal: 'screen',
    docId: 'computer-use',
    target: { page: 'features', item: 'plugins.computer_use' },
    title: '电脑操作（替你动手）',
    titleEn: 'Computer Use',
    tagline: '在她先指给你看的基础上，经你允许代为点击、输入或完成重复步骤，随时一动即停',
    taglineEn: 'Acts on desktop controls with visual pointer previews and instant user takeover',
    triggers: ['开启后在对话里让她代办', '顶栏控制横幅随时一键停止'],
    triggersEn: ['Ask in chat once enabled', 'Top banner instant stop'],
  },
  harness_bridge: {
    code: 'CAP-11',
    goal: 'coding',
    docId: 'other-kernels',
    guideId: 'local-models',
    tour: 'teach-kernel',
    target: { page: 'settings', group: 'kernel', item: 'kernel' },
    title: '外部内核接入（Claude / Codex）',
    titleEn: 'External Kernel Bridge',
    tagline: '直接用你电脑上已登录的 Claude Code、Codex 或兼容 ACP 智能体驱动角色',
    taglineEn: 'Drive the character with your locally installed Claude Code, Codex, or ACP agent',
    triggers: ['设置 › AI 引擎 › 更换内核'],
    triggersEn: ['Settings › AI Engine › Switch Kernel'],
  },
  coding_sessions: {
    code: 'CAP-12',
    goal: 'coding',
    docId: 'coding-sessions',
    target: { page: 'features', item: 'plugins.coding_sessions' },
    title: '智能体会话与审批联动',
    titleEn: 'Coding Sessions & Approvals',
    tagline: '监听外部 Claude Code / Codex 会话进度，等审批或跑完时在桌面提醒并替你汇报',
    taglineEn: 'Tracks external coding sessions and surfaces approvals or completions on desktop',
    triggers: ['任务页 › 外部会话分组', '桌面通知条'],
    triggersEn: ['Tasks › External sessions', 'Desktop notice bar'],
  },
  external_access: {
    code: 'CAP-13',
    goal: 'coding',
    docId: 'external-agents',
    target: { page: 'features', item: 'plugins.external_access' },
    title: '外部智能体与接口接入',
    titleEn: 'External Agent Access',
    tagline: '开放受控审批接口，让其他本地脚本或外部工作流向角色发送事件与协作请求',
    taglineEn: 'Controlled local integration endpoints with approval gating for external tools',
    triggers: ['功能 › 外部智能体接入'],
    triggersEn: ['Features › External Access'],
  },
  motion_generation: {
    code: 'CAP-14',
    goal: 'creative',
    docId: 'motion-generation',
    target: { page: 'features', item: 'plugins.motion_generation' },
    title: '文本动作生成',
    titleEn: 'Text-to-Motion Generation',
    tagline: '输入一句中文/英文描述即可生成角色新动作并试播（需外接独立显卡动作生成服务）',
    taglineEn: 'Generate new character motions from text prompts via a self-hosted motion server',
    triggers: ['角色页 › 动作 › 生成', '快捷轮盘'],
    triggersEn: ['Character › Motions › Generate', 'Quick wheel'],
  },
  motion_capture: {
    code: 'CAP-15',
    goal: 'creative',
    docId: 'motion-capture',
    target: { page: 'features', item: 'plugins.motion_capture' },
    title: '视频动捕提取动作',
    titleEn: 'Video Motion Capture',
    tagline: '上传一段人物视频提取骨骼动作应用到角色身上（需外接视频动捕服务）',
    taglineEn: 'Extract character animations from video clips via a self-hosted mocap server',
    triggers: ['角色页 › 舞蹈 › 动捕', '快捷轮盘'],
    triggersEn: ['Character › Dance › Mocap', 'Quick wheel'],
  },
};

export function setupTierOf(pluginId: PluginId): SetupTier {
  const p = PLUGINS.find((x) => x.id === pluginId);
  if (!p) return 'ready';
  if (p.cost === 'service') return 'self_host';
  if (p.cost === 'local' || p.cost === 'none') return 'ready';
  return 'account';
}

export const SHOWCASE_ITEMS: readonly CodexShowcaseItem[] = PLUGINS.map((p) => {
  const meta = SHOWCASE_META[p.id as PluginId];
  return {
    id: p.id as PluginId,
    code: meta.code,
    section: p.section,
    goal: meta.goal,
    tier: setupTierOf(p.id as PluginId),
    defaultOn: p.default,
    requires: p.requires,
    permissions: p.permissions,
    requiredServices: p.required_services,
    cost: p.cost,
    docId: meta.docId,
    ...(meta.guideId ? { guideId: meta.guideId } : {}),
    ...(meta.tour ? { tour: meta.tour } : {}),
    target: meta.target,
    title: meta.title,
    titleEn: meta.titleEn,
    tagline: meta.tagline,
    taglineEn: meta.taglineEn,
    triggers: meta.triggers,
    triggersEn: meta.triggersEn,
  };
});

export interface MergedCodex {
  version: string;
  entries: readonly CodexEntry[];
  guides: readonly CodexGuide[];
  notices: readonly CodexNotice[];
  showcase: readonly CodexShowcaseItem[];
}

/** Merges an optional online-synced remote bundle on top of the offline built-in bundle. */
export function mergeCodex(remote?: CodexRemoteBundle | null): MergedCodex {
  if (!remote) {
    return {
      version: 'builtin',
      entries: BUILTIN_ENTRIES,
      guides: BUILTIN_GUIDES,
      notices: BUILTIN_NOTICES,
      showcase: SHOWCASE_ITEMS,
    };
  }
  const entryMap = new Map(BUILTIN_ENTRIES.map((e) => [e.id, e]));
  for (const patch of remote.entries ?? []) {
    const prev = entryMap.get(patch.id);
    if (prev) {
      entryMap.set(patch.id, { ...prev, ...patch, related: patch.related ?? prev.related });
    } else if (patch.title && patch.body && patch.group) {
      entryMap.set(patch.id, {
        id: patch.id,
        group: patch.group,
        title: patch.title,
        order: patch.order ?? 99,
        ...(patch.plugin ? { plugin: patch.plugin } : {}),
        ...(patch.target ? { target: patch.target } : {}),
        ...(patch.tour ? { tour: patch.tour } : {}),
        related: patch.related ?? [],
        body: patch.body,
      });
    }
  }
  const guideMap = new Map(BUILTIN_GUIDES.map((g) => [g.id, g]));
  for (const patch of remote.guides ?? []) {
    const prev = guideMap.get(patch.id);
    if (prev) guideMap.set(patch.id, { ...prev, ...patch });
  }
  const seenNotice = new Set<string>();
  const notices: CodexNotice[] = [];
  for (const n of [...(remote.notices ?? []), ...BUILTIN_NOTICES]) {
    if (seenNotice.has(n.id)) continue;
    seenNotice.add(n.id);
    notices.push(n);
  }
  return {
    version: remote.version || 'online',
    entries: [...entryMap.values()].sort((a, b) => groupAt(a.group) - groupAt(b.group) || a.order - b.order),
    guides: [...guideMap.values()],
    notices,
    showcase: SHOWCASE_ITEMS,
  };
}

const BY_ID = new Map(BUILTIN_ENTRIES.map((e) => [e.id, e]));

export const codexEntry = (id: string): CodexEntry | undefined => BY_ID.get(id);

export const codexGroupEntries = (group: string, entries: readonly CodexEntry[] = BUILTIN_ENTRIES): CodexEntry[] =>
  entries.filter((e) => e.group === group);

export const codexPageEntries = (page: string | undefined, entries: readonly CodexEntry[] = BUILTIN_ENTRIES): CodexEntry[] =>
  entries.filter((e) => e.target?.page === page);

/** Scores and returns matching entries & guides for instant search (Codex search bar + Cmd+K). */
export function searchCodex(
  query: string,
  codex: MergedCodex = mergeCodex(null),
): { entries: CodexEntry[]; guides: CodexGuide[]; showcase: CodexShowcaseItem[] } {
  const q = query.trim().toLowerCase();
  if (!q) return { entries: [...codex.entries], guides: [...codex.guides], showcase: [...codex.showcase] };
  const tokens = q.split(/\s+/).filter(Boolean);
  const scoreText = (title: string, body: string): number => {
    const t = title.toLowerCase();
    const b = body.toLowerCase();
    let score = 0;
    if (t === q) score += 100;
    else if (t.includes(q)) score += 50;
    if (b.includes(q)) score += 20;
    for (const tok of tokens) {
      if (t.includes(tok)) score += 15;
      if (b.includes(tok)) score += 5;
    }
    return score;
  };
  const entries = codex.entries
    .map((e) => ({ e, s: scoreText(e.title, `${e.id} ${e.plugin ?? ''} ${e.body}`) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.e);
  const guides = codex.guides
    .map((g) => ({ g, s: scoreText(`${g.title} ${g.titleEn}`, `${g.subtitle} ${g.subtitleEn} ${g.bodyZh} ${g.bodyEn}`) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.g);
  const showcase = codex.showcase
    .map((it) => ({ it, s: scoreText(`${it.title} ${it.titleEn}`, `${it.tagline} ${it.taglineEn} ${it.id} ${it.code}`) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s)
    .map((x) => x.it);
  return { entries, guides, showcase };
}
