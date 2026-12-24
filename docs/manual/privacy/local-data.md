---
id: local-data
group: privacy
title: 本地数据：存在哪、怎么删
order: 2
target: {"page":"settings","group":"privacy","item":"delall"}
related: filters, memory, copy-diagnostics, install
---

你和她的对话、她的记忆和活动记录都存在你自己的电脑上，没有云端副本。

> [!NOTE]
> 你和她说的话要发给你选的模型服务，她才能回答。发出去的部分按那家服务商的规定保存，在这里删不掉。用本机模型时，对话不发给模型服务商；但如果你接了联网搜索服务、用了在线语音服务，或开了实时桌面协作，搜索的词、要念的文字和协作的画面仍会发给对应的服务，见[排除名单与脱敏](filters.md)。

## 留多久

对话和记忆一直留着，直到你删。看屏幕得到的东西，过期自己删：

| 内容 | 留多久 |
| --- | --- |
| 截图 | 2 小时 |
| 从屏幕读到的文字、操作时间线 | 24 小时 |
| 每十分钟的摘要 | 30 天（历史记录保留时长设成 7 天时，按 7 天） |
| 每个应用用了多久 | 7 天 |
| 每类应用每小时用了多久（屏幕感知开着时记） | 30 天（历史记录保留时长设成 7 天时，按 7 天） |
| 她每小时坐着、站着、走动多久，做过哪些动作 | 30 天（历史记录保留时长设成 7 天时，按 7 天） |
| 她在桌面的时长，你点她、拖她的次数 | 跟历史记录保留时长走 |
| 日报和周报 | 30 天（历史记录保留时长设成 7 天时，按 7 天） |
| 每一轮对话和任务的运行明细 | 30 天（历史记录保留时长设成 7 天时，按 7 天） |

运行记录和日志默认一直保留，可以在[历史记录保留时长](app:settings/privacy/archive)里改成 7 天或 30 天。

## 删除

| 想删什么 | 在哪删 |
| --- | --- |
| 最近看到的屏幕内容 | [功能 › 屏幕感知 › 清除最近观察记录](app:features/delrecent)，选 15 分钟、1 小时或今日 |
| 全部活动记录 | [功能 › 屏幕感知 › 清空活动记录](app:features/delact)。整理好的项目不会删，见[回顾和项目](../sense/review.md) |
| 某一条记忆，或全部记忆 | [记忆](app:memory)页 |
| 所有内容 | [删除所有本地数据](app:settings/privacy/delall) |

前两行要[屏幕感知](app:features/plugins.screen_awareness)开着才能点。它关着时，先点「开启」，再回来删。

**删除所有本地数据**，点之前看清楚：

| 会删掉 | 会留下 |
| --- | --- |
| 全部对话和记忆 | 设置、名单、API Key 和登录 |
| 任务、提醒、日报和活动记录，桌面上的卡片、未读和最近消息 | 角色、外观和舞蹈 |
| 生成和捕捉的动作 | 下载的语音模型 |
| 你授权过的文件夹，要重新授权 | 她已经写好交给你的文件 |
| 运行记录和日志 | |

正在运行的任务会停下，后台服务会自动重启。

> [!WARNING]
> 删除后不能恢复。想留一份记忆，先在[记忆](app:memory)页的「管理」里导出。

## 存在哪里

| 内容 | Mac | Windows |
| --- | --- | --- |
| 对话、记忆、活动记录 | `~/Library/Application Support/AgenticComplex/agentd/` | `%LOCALAPPDATA%\Agentic Complex\agentd\` |
| 设置、日志、角色和舞蹈 | `~/Library/Application Support/local.agenticcomplex.companion/` | `%APPDATA%\local.agenticcomplex.companion\` |
| 页面日志 | `~/Library/Logs/AgenticComplex/` | `%LOCALAPPDATA%\Agentic Complex\Logs\` |
| 语音模型 | `~/Library/Application Support/AgenticComplex/` | `%LOCALAPPDATA%\Agentic Complex\` |
| API Key 和登录 | 系统的「钥匙串」，名称是 Agentic Complex | 加密保存，只有你的 Windows 账户能读 |

[数据文件夹](app:settings/privacy/datadir)旁的「打开」，打开的是第二行那个，里面没有对话和记忆。

除了 API Key 和登录，其他文件没有加密。能用你这个电脑账户的人和程序都读得到，备份软件也会带走它们。

应用更新要改动提醒和定时任务的存法时，会先把原来的另存一份，和对话放在同一个文件夹，14 天后自动删掉。

## 不聊天时，它会连到哪里

- **检查更新**：启动后和之后每 6 小时，连 GitHub。在[自动检查更新](app:settings/about/update)里关。
- **信箱和公告**：打开主页、信箱或公告窗时，从 GitHub 和文档网站取。
- **下载模型**：你点了下载才会开始。
- **组件列表**：后台服务每次启动后，第一次打开设置的[关于](app:settings/about)，或在功能页开着语音、视频动捕时，以及要用的 GPT-SoVITS 引擎或牌桌素材还没下载时，从 GitHub 取一次能装的组件和版本。

它们不带你的账号和内容。应用没有使用统计，也不会上报崩溃。

AI 引擎换成 [Codex](../tasks/other-kernels.md) 后，还有 Codex 自己的连接，它们不经过本应用：Codex 用你的登录（ChatGPT 账号或 OpenAI 的 API Key）连 OpenAI，也会连 GitHub 查新版本。

## 清得干干净净

卸载应用不会删除数据。先「删除所有本地数据」，[卸载](../start/install.md)后再删掉上表里的文件夹。Mac 上在「钥匙串访问」里搜索 Agentic Complex，把找到的条目删掉。
