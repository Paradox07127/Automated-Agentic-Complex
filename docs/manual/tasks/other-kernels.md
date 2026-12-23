---
id: other-kernels
group: tasks
title: 外部 AI 引擎接入
order: 4
plugin: harness_bridge
target: {"page":"settings","group":"kernel","item":"kernel"}
tour: teach-kernel
related: ai-chat, model-offline, coding-sessions, dispatch-tasks
---

改用你电脑上已经装好的 Claude Code、Codex 或其他智能体来回答和做事，走它们自己的账号和额度。默认关着，用的是应用自带的 Pi。

第一次接模型，先看[AI 对话](../talk/ai-chat.md)。想接自己部署的模型，用自带的 Pi 就行，见[接入本机模型](../../guides/local-models.md)。

## 选哪一个

| AI 引擎 | 要准备什么 | 花谁的钱 |
| --- | --- | --- |
| Pi（内置） | 不用装，要接一个模型账号 | 你接的模型账号 |
| Claude Code | 装好并登录 | Claude 账号的额度 |
| Codex | 装好并登录，或填 OpenAI 的 API Key | ChatGPT 账号的额度，或按用量付费 |
| ACP | 装好一个支持 ACP 的智能体并登录 | 那个智能体自己的账号 |

ACP 是智能体之间通用的接法，Cursor、GitHub Copilot、Kimi Code、Qwen Code、OpenCode、DeepSeek Harness 等都有支持它的版本，以应用里列出来的为准。

## 换过去

1. 在电脑上装好并登录那个程序。Claude Code 用 `claude auth login`，Codex 用 `codex login`。
2. 打开[设置 › AI 引擎](app:settings/kernel/kernel)，点开「更换 AI 引擎」，选中它。
3. 选 ACP 时，再在[ACP 智能体](app:settings/kernel/acpAgent)里挑一个。

第一次换会连同「外部 AI 引擎接入」一起打开，等几秒。然后跟她说一句话，她能回答就好了。

### 找不到它

页面上写着卡在哪一步：

| 停在 | 怎么办 |
| --- | --- |
| 已安装 | 没有找到这个程序。装好后点「重新检测」 |
| 入口可用 | 版本太旧或装坏了。更新它，再点「重新检测」 |
| 已登录 | 点「在终端运行」登录，回来点「重新检测」 |

### 挑一个 ACP 智能体

电脑上已有的排在前面。「更多（需下载）」里的要先下载，点「安装」，或点「下载并运行」。下载要用到 npm 或 uv。

写着「直连模式」的，应用能直接接它，点「改用」就换过去，比走 ACP 好。

## 账号和模型

| 设置 | 怎么选 |
| --- | --- |
| [账号来源](app:settings/kernel/acct) | 「复用本机 CLI 登录」用终端里登录的账号；「在应用内登录」另登一个，互不影响。Codex 还能选「使用 API 凭据」，只支持 OpenAI 官方的 Key |
| [登录](app:settings/kernel/kernelLogin) | 选了「在应用内登录」时，在这里打开浏览器登录或登出。5 分钟内没登完要重来 |
| [主会话模型](app:settings/kernel/mainModel) | 不选就用 AI 引擎自己的默认模型（「引擎默认」）。新出的模型点「刷新列表」 |
| [主会话强度](app:settings/kernel/mainEffort) | 越高想得越久，也越费额度。「应用默认」：平时对话按 AI 引擎自己的设置，她主动开口时用低强度，更快、更省 |

自带的 Pi 会读你自己的 Pi 配置：`~/.pi/agent/models.json`（设了 `PI_CODING_AGENT_DIR` 就读那个文件夹）里直接写了密钥的服务商，会出现在「模型提供方」里，标着「用 Pi 配置里的密钥」。选中它以后，用 CC Switch 这类工具改了它的地址或密钥，下一句话就生效。应用里给同一个服务商存过密钥时，用应用里的。应用只读这个文件，不改它；里面对 Anthropic、OpenAI 等应用自带提供方的改动不生效。

ACP 智能体用它自己的登录，这里没有「账号来源」。DeepSeek Harness 可以选用 DeepSeek 账号，或用应用里存的 DeepSeek Key。

## 能做多少事

> [!WARNING]
> 外部 AI 引擎在对话里会带着它自己的文件和命令工具，也用你给它配的插件和说明。它要改文件或运行命令时，会出一张审批卡，3 分钟没人理就算拒绝。你在它自己的设置里放行过的操作，可能不会再问。

整理记忆、写简报这类后台工作只交给能关掉自己工具的 AI 引擎。选了做不到这一点的 ACP 智能体时，对话照常用它；后台工作改用自带的 Pi 和你已连接的模型，没有连接时会停下并说明原因。

自带的 Pi 有同样的工具，只在打开[派发任务与定时任务](app:features/plugins.personal_agent)后才能用，下面几项管着它：

| 设置 | 管什么 | 默认 | 哪个 AI 引擎有 |
| --- | --- | --- | --- |
| [写文件或运行命令前请求批准](app:settings/kernel/piApproval) | 写文件、改文件、运行命令之前先出卡片 | 开 | Pi |
| [单次运行费用上限](app:settings/kernel/maxCost) | 她做一件事花到这个数就中止 | 10 美元 | Pi |
| [工作区](app:settings/kernel/workspace) | 她新建和修改文件的文件夹 | 个人文件夹里的 `AgenticComplex` | 全部 |

> [!WARNING]
> 关掉「写文件或运行命令前请求批准」后，她改文件、运行命令、读工作区以外的文件都不再问你，删错了也找不回来。建议一直开着。

[每日费用上限](app:settings/kernel/capUsd)对所有 AI 引擎都有效，见[花费和每日上限](../basics/usage-cap.md)。外部 AI 引擎的金额是估算，看实际用量要去它自己的账号里查。

## 开发者模式里的设置

先在[设置 › 关于](app:settings/about/dev)打开「开发者模式」，AI 引擎页才会多出这几项：

| 设置 | 管什么 | 默认 |
| --- | --- | --- |
| [按用途分配 AI 引擎](app:settings/kernel/routes) | 让不同的事用不同的 AI 引擎、模型和强度 | 跟随主 AI 引擎 |
| [Pi 内置工具](app:settings/kernel/piTools) | 只供查看：Pi 有哪些工具、哪些要审批、哪些电脑上没装 | — |
| [运行来源](app:settings/kernel/runsrc) | 用应用自带的 Pi，还是电脑上另装的 | 随应用提供 |
| [可执行文件](app:settings/kernel/exe) | 指定用哪一个程序，电脑上装了好几个版本时用 | 自动检测 |

「按用途分配 AI 引擎」分成六种用途：

| 用途 | 什么时候用到 |
| --- | --- |
| 对话 | 你和她聊天 |
| 后台任务 | 派出去的任务和定时任务 |
| 主动判断 | 决定现在要不要搭话 |
| 屏幕理解 | 看懂屏幕感知读到的内容 |
| 记忆与日志 | 整理记忆、写工作记录 |
| 电脑操作 | 连着替你操作一个窗口 |

常见的分法是对话用聪明的，「主动判断」和「记忆与日志」用便宜的。

## 换了以后

- **对话和记忆都在**。它们存在应用里，换 AI 引擎不会丢。
- **正在做的事会中断**。等她做完再换。
- **能联网的方式会变**。Claude Code 和 Codex 自带搜索，Pi 要另配一个搜索服务。
- **说话的感觉会变**。人设一样，模型不一样。

换回来：在「更换 AI 引擎」里选 Pi。

## 常见问题

**没有「测试连接」**：只有 Pi 有。外部 AI 引擎直接跟她说句话就知道通不通。

**终端里登录了，这里还写未登录**：点「重新检测」。「账号来源」要选「复用本机 CLI 登录」。

**提示 API 凭据仅支持 OpenAI 官方地址**：Codex 不能接别家的兼容接口。用 Pi 的「兼容 API」。

**AI 引擎启动超时**：点「重新检测」。还不行，就在终端里单独运行一次那个程序，看它报什么。

**额度用完了**：外部 AI 引擎用的是它自己的额度，等它恢复，或先换回 Pi。

更多情况见[模型连不上](../trouble/model-offline.md)。
