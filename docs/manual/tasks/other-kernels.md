---
id: other-kernels
group: tasks
title: 外部 AI 引擎接入
order: 4
plugin: light_ai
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
| Claude Code | 装好并登录，或填 Anthropic 的 API Key | Claude 账号的额度，或按用量付费 |
| Codex | 装好并登录，或填 OpenAI 的 API Key | ChatGPT 账号的额度，或按用量付费 |
| ACP | 装好一个支持 ACP 的智能体并登录 | 那个智能体自己的账号 |

ACP 是智能体之间通用的接法，Cursor、GitHub Copilot、Kimi Code、Qwen Code、OpenCode、DeepSeek Harness 等都有支持它的版本。

## 换过去

1. 在电脑上装好并登录那个程序。登录 Claude Code 用：

   ```bash
   claude auth login
   ```

   登录 Codex 用：

   ```bash
   codex login
   ```
2. 打开[设置 › AI 引擎](app:settings/kernel/kernel)，点它的卡片。每个装好的 ACP 智能体也各有一张[卡片](app:settings/kernel/acpAgent)。

几秒后就换好了。然后跟她说一句话，她能回答就好了。

### 找不到它

引擎卡片上写着它的状态。选中的引擎用不了时，卡片下面写着原因和要运行的命令；没装的 Codex 或 Claude Code，点它的卡片就给出安装命令：

| 写着 | 怎么办 |
| --- | --- |
| 没有安装，或未找到可执行文件 | 没有找到这个程序。装好后点「重新检测」 |
| 通信入口不可用 | 版本太旧或装坏了。更新它，再点「重新检测」 |
| 未登录 | 点「在终端运行」登录，回来点「重新检测」；也可以在下面的账号那一行点「登录」直接登录 |

### 装一个 ACP 智能体

引擎卡片只列出这台电脑上装好的。卡片下面的「更多引擎」列着几种常见的，点「在终端运行」就用下面的命令安装。别的要自己装：

1. 照那个智能体官网的说明装好。
2. 在终端里运行一次它的命令，按提示登录。
3. 回到应用，点「重新检测」，再点它的卡片。

这几个可以在终端里用 npm 安装，要先装好 Node.js：

- OpenCode，装好后的命令是 `opencode`：

  ```bash
  npm install -g opencode-ai
  ```

- Kimi Code，装好后的命令是 `kimi`：

  ```bash
  npm install -g @moonshot-ai/kimi-code
  ```

- Qwen Code，装好后的命令是 `qwen`：

  ```bash
  npm install -g @qwen-code/qwen-code
  ```

- GitHub Copilot，装好后的命令是 `copilot`：

  ```bash
  npm install -g @github/copilot
  ```

- Cline，装好后的命令是 `cline`：

  ```bash
  npm install -g cline
  ```

- Kilo，装好后的命令是 `kilo`：

  ```bash
  npm install -g @kilocode/cli
  ```

DeepSeek Harness 在 Mac 和 Windows 上装好它的桌面应用就行；在 Windows 上如果用免安装便携版，需要把 `dsh` 加进终端能运行的 `PATH`。应用还认得这些：Amp、Google Antigravity、Auggie CLI、Autohand Code、Bob、Codebuddy Code、Cortex Code、Corust Agent、crow-cli、Cursor、DeepAgents、Devin、DimCode、Dirac、Factory Droid、fast-agent、GLM Agent、goose、Grok Build、Harn、Junie、Kimchi、Kiro CLI、MiniMax Code、Minion Code、Mistral Vibe、Muse Code、Nova、pi ACP、Qoder CLI、siGit Code、Stakpak、VT Code。

写着「这台电脑上找不到」的，是你选过、但电脑上没有的。照上面装好它，或另选一个。

## 账号和模型

| 设置 | 怎么选 |
| --- | --- |
| [账号来源](app:settings/kernel/acct) | 用账号还是 API Key。Claude Code、Codex 和 DeepSeek Harness 可以选。Claude Code 选「Anthropic API」见下面。Codex 的「ChatGPT 账号」用已登录的那一处，见下面；「OpenAI API」按用量付费，只支持 OpenAI 官方的 Key |
| [登录](app:settings/kernel/kernelLogin) | Codex 和 Claude Code 可以在这里打开浏览器登录或退出登录，和终端里的登录互不影响。5 分钟内没登完要重来。用这里的登录时，你自己给它配的 MCP 服务器和其他设置不生效；想用它们，就在终端里登录 |
| [对话用的模型](app:settings/kernel/mainModel) | 不选就用 AI 引擎自己的默认模型（「引擎默认」）；Codex 用你在它的配置文件里选的那个。新出的模型点「刷新列表」 |
| [对话思考强度](app:settings/kernel/mainEffort) | 默认「跟随引擎」。是否开启「派发任务与定时任务」都不影响对话的思考强度。你也可以选模型支持的档位，调高可能等得更久、消耗更多额度。 |

Claude Code 可以只在应用里用 API Key，不花订阅额度：「账号来源」选「Anthropic API」，在下面填 Claude Console 里建的 Key。套餐附带的 API 额度也是这样用的。

- 对话、后台、交给 Claude Code 的任务和实时桌面协作里的 Claude 都用这个 Key。电脑上其他地方的 Claude Code 照旧用你登录的账号。
- 你给 Claude Code 配的 MCP 服务器、Skills 和其他设置照常生效。
- Key 保存在系统的凭据库里。Claude Code 要用时才去取，它运行的命令和 MCP 服务器不会带上它。
- Key 发往 Anthropic 官方。你在 Pi 里给 Anthropic 设过别的接口地址时，Key 的上方会显示那个地址，Key 就发到那里；可以在这里改回。
- Key 没有填写或不被接受时，应用会说明原因，不会改用订阅。
- 对话和后台都换成别的引擎后，交给 Claude Code 的任务又用它自己登录的账号。

如果你在 Codex 的配置文件里设了别的模型服务，不用登录 ChatGPT 也能用它，账号那一行会写明。应用不会自动改用它，要你自己选 Codex。

同一个 ChatGPT 账号有三处可以登录：终端里的 Codex、应用内的 Codex、自带的 Pi。只要有一处登录了，她就能回答：

- 你选的那一处登录着，就一直用它。
- 它没有登录时，应用自动改用另一处，引擎卡片下面会写明现在用的是哪个引擎、哪个账号。
- 后台用的模型也一样，它自己那一行会写明现在用的是哪一处；用不了时，也写明原因和办法。
- 不会自动改用按用量付费的 API Key，也不会替你登录、退出登录或搬动登录信息。

自带的 Pi 会读你自己的 Pi 配置：`~/.pi/agent/models.json`（设了 `PI_CODING_AGENT_DIR` 就读那个文件夹）里直接写了密钥的服务商，会出现在「Pi 的模型提供方」里，标着「用 Pi 配置里的密钥」。选中它以后，用 CC Switch 这类工具改了它的地址或密钥，下一句话就生效。应用里给同一个服务商存过密钥时，用应用里的。应用只读这个文件，不改它；里面对 Anthropic、OpenAI 等应用自带提供方的改动不生效。

ACP 智能体用它自己的登录，不能改用 API Key。DeepSeek Harness 例外：可以选用 DeepSeek 账号，或用应用里存的 DeepSeek Key。

## 后台用的模型

[后台用的模型](app:settings/kernel/background)可以给后台的事另选一个 AI 引擎和模型，默认跟随你选的 AI 引擎。

| 用哪个 | 做什么 |
| --- | --- |
| 上面选的 AI 引擎 | 你和她聊天，她在聊天里替你操作电脑 |
| 后台用的模型 | 派出去的任务和定时任务、决定要不要搭话、看懂屏幕、整理记忆、写日志和简报 |

常见的分法是聊天用聪明的，后台用便宜的。

## 能做多少事

> [!WARNING]
> 外部 AI 引擎在对话里会带着它自己的文件和命令工具，也用你给它配的插件。你写给它的编程说明（`CLAUDE.md`）只在派出去的任务里照做，聊天时不读；Codex 的 `AGENTS.md` 关不掉，聊天时仍会读到。要不要先问你，看下面的[她动手前要不要问你](app:settings/kernel/approvalMode)。

你给任务选了文件或文件夹时，Claude Code 还会先读工作区和那些文件夹里的 `CLAUDE.md`，照着做；聊天时不读这些。你接的服务要你打开网页时，会先出卡片问你；要你填表时，应用填不了，会替你拒绝，并让她告诉你。

在对话里，Claude Code 还有事在后台做时，她不等它，先回答你；做完后，她在同一个对话里告诉你。中途换模型或思考强度不会打断它；让她停下，它派出的助手也停，留着运行的程序不停。

整理记忆、写简报这类后台工作只交给能关掉自己工具的 AI 引擎。选了做不到这一点的 ACP 智能体时，对话照常用它；后台工作改用自带的 Pi 和你已连接的模型，没有连接时会停下并说明原因。

打开[派发任务与定时任务](app:features/plugins.personal_agent)后，内置 Pi 才能在对话中使用自己的工具。它读你的 Pi 设置、Skills、工作区和上层文件夹里的 `AGENTS.md`（没有时读 `CLAUDE.md`），也读工作区里的 Skills。

要给 Pi 加外部工具，在 Pi 的个人配置目录里编辑 `mcp.json`。默认位置是 `~/.pi/agent/mcp.json`，设了 `PI_CODING_AGENT_DIR` 时用那个目录。它可以沿用你在 Pi 里的 MCP 登录。工作区的 `.pi/mcp.json` 和自定义 Pi 扩展不会载入。改完配置后，先让手头的任务结束，再完全退出应用并重新打开。已有的 Pi 会话可能继续使用删掉的工具。

下面几项管着她能做多少：

| 设置 | 管什么 | 默认 | 哪个 AI 引擎有 |
| --- | --- | --- | --- |
| [她动手前要不要问你](app:settings/kernel/approvalMode) | 运行命令、改文件、用外部工具之前问不问你 | 自动 | 全部 |
| [单次运行费用上限](app:settings/kernel/maxCost) | 她做一件事花到这个数就中止 | 10 美元 | Pi，用 ChatGPT 账号时不管 |
| [工作区](app:settings/kernel/workspace) | 她新建和修改文件的文件夹 | 个人文件夹里的 `AgenticComplex` | 全部 |

「她动手前要不要问你」有三档：

| 选项 | 她怎么做 |
| --- | --- |
| 每次问我 | 每次都先出一张卡片。卡片上可以选「本会话都允许同类操作」，这个对话里同样的事就不再问；删文件、对外发送、读写密钥和登录信息这类私密文件（你自己交给她读的除外，见下文），以及标红的危险操作每次都问 |
| 自动 | 直接做。删除、发送、付款这类收不回来的事，你没说过要做，她会先在对话里问你。删整个文件夹、强制推送这类标红的危险操作，和碰到密钥的事，你说过要做就做，没说过才出一张卡片问一次；她问过你、你答了「好」也算说过 |
| 全部放行 | 直接做，不再问你 |

改了马上生效，正在做的事和派出去的任务也照新的来，不会停下。你拖给她或选给她的文件和文件夹，她读的时候不再问你。这样的文件夹里，`.env` 这类放密钥的文件还是按上面选的那一档；`auth.json` 这类别的登录文件，还有你单独交给她的私密文件，用有的 AI 引擎时会不问就读。

> [!WARNING]
> 选「全部放行」后，她删文件、改文件都不再问你，删错了不一定找得回来。
> 选「自动」并且用 Codex 时，它在工作文件夹里做的事也不会问，包括删除文件。

「设置 › AI 引擎」里的[按角色习惯追问](app:settings/kernel/personaQuestions)默认关闭。对话和派出去的任务里，角色保留说话的口吻，不因性格设定多问一次。想让她按自己的习惯追问，可以打开。必要的澄清、你要求的确认和批准卡照常保留。

[对话里的电脑操作](computer-use.md)单独确认，实时桌面协作使用倒数。交给 Claude Code 或 Codex 的任务由引擎自己判断什么时候需要停下来问你。第一次用某个文件夹也会问，用整个个人文件夹每次都问。引擎用不了「自动」时，设置里会写明实际生效的方式。

[每日费用上限](app:settings/kernel/capUsd)对所有 AI 引擎都有效，见[花费和每日上限](../basics/usage-cap.md)。外部 AI 引擎的金额是估算，看实际用量要去它自己的账号里查。

## 开发者模式里的设置

先在[设置 › 关于](app:settings/about/dev)打开「开发者模式」，AI 引擎页才会多出这几项：

| 设置 | 管什么 | 默认 |
| --- | --- | --- |
| [Pi 内置工具](app:settings/kernel/piTools) | 只供查看：Pi 有哪些工具、哪些电脑上没装，哪些 MCP 服务没能启动或需要登录 | — |
| [运行来源](app:settings/kernel/runsrc) | 用应用自带的 Pi，还是电脑上另装的 | 随应用提供 |
| [可执行文件](app:settings/kernel/exe) | 指定用哪一个程序，电脑上装了好几个版本时用 | 自动检测 |

## 换了以后

- **对话和记忆都在**。它们存在应用里，换 AI 引擎不会丢。
- **正在做的事会中断**。等她做完再换。
- **能联网的方式会变**。Claude Code 和 Codex 自带搜索，Pi 要另配一个搜索服务。
- **说话的感觉会变**。人设一样，模型不一样。

换回来：点 Pi 的卡片。

## 常见问题

**不知道通不通**：点[测试连接](app:settings/kernel/mtest)后面的「测试」。它用现在选的引擎、账号和模型发一次很短的请求，会用掉一点额度。

**终端里登录了，这里还写未登录**：点「重新检测」，并选「ChatGPT 账号」，不要选「OpenAI API」。

**想让 Codex 用别家的兼容接口**：「OpenAI API」只能用 OpenAI 官方的 Key。别家的接口，用 Pi 的「兼容 API」。

**负责对话的程序没有按时启动**：点「重新检测」。还不行，就在终端里单独运行一次那个程序，看它报什么。

**额度用完了**：外部 AI 引擎用的是它自己的额度，等它恢复，或先换回 Pi。

更多情况见[模型连不上](../trouble/model-offline.md)。
