# 工具网关与授权路径

[English](tool-gateway.en.md)

agentd 给模型的每个工具调用，由 `agent/agentd/tool_gateway/` 决定走哪种授权方法、等多久、什么时候撤销，并记进同一份决策 trace 和效果账本。桌面工具由 Companion 最终把关（插件开关、排除名单与拒绝规则、停止、用户接管）；网关只命名方法、持有 agentd 这一侧的桌面租约、记录发生了什么。

| 模块 | 内容 |
|---|---|
| [policy.py](../../agent/agentd/tool_gateway/policy.py) | `ApprovalPolicy`（单例 `POLICY`）、`Verdict`、`UNTIL_ANSWERED`；唯一调用 `danger.classify` 的模块 |
| [registry.py](../../agent/agentd/tool_gateway/registry.py) | `ToolSpec`、`BUILTIN`（每个内置工具的族与模式）、`STARTS`、`ToolSource`、`check()`、`Offer` |
| [ledger.py](../../agent/agentd/tool_gateway/ledger.py) | `EffectLedger`：`runs.sqlite`（`infra.paths.runs_db()`）里 `character_effects` 表的记账入口：效果只经它准备和结清 |
| [desktop.py](../../agent/agentd/tool_gateway/desktop.py) | `DesktopLeases`（角色 run 的桌面租约）；own 会话用的 `release_session` / `status`；唯一构造 `ComputerControlClient` 的地方 |
| [gateway.py](../../agent/agentd/tool_gateway/gateway.py) | `ToolGateway`（每个 `CharacterAgentController` 一个，即 `self.tools`） |
| [computer_use.py](../../agent/agentd/tool_gateway/computer_use.py) | `ComputerControlClient`：桌面工具的参数校验、经外壳执行，和给模型看的观察文字；被拒或结果不明的动作不重试 |
| [web.py](../../agent/agentd/tool_gateway/web.py)、[net_guard.py](../../agent/agentd/tool_gateway/net_guard.py)、[page_text.py](../../agent/agentd/tool_gateway/page_text.py) | 联网搜索和读网页；`net_guard` 检查地址、跳转和解析到的 IP；`page_text` 从网页取文字，见[读网页](#读网页) |

规则本身是 [danger.py](../../agent/agentd/sessions/danger.py) 里的一张表：每行一个规则名和一个正则，在整条命令里找，引号里碰巧出现也算；文件看路径。它只把卡片标红，并告诉自动模式哪些调用要多看一眼，不拦任何命令。每张审批卡都由 [approvals.py](../../agent/agentd/sessions/approvals.py) 的 `ApprovalBroker` 持有；她自己工作的审批经 [services/approvals.py](../../agent/agentd/character_agent/services/approvals.py) 交给它。网页卡片是 [ApprovalCard.tsx](../../web/src/features/approval/ApprovalCard.tsx)。

## 路径

| 路径 | 调用者 | 策略调用 | 方法 | 呈现者 | 记录 |
|---|---|---|---|---|---|
| Claude PermissionRequest（own 会话的 http hook，或用户装的审批 hook） | `api/hooks.py` `/hook/claude` → `broker.open` | `POLICY.card` | `card` | broker 卡片 | `approval.*` |
| Codex 命令 / 文件改动审批 | `own.py` `ask` → `broker.open` | `POLICY.card` | `card` | broker 卡片 | `approval.*`、`tool.verdict` |
| 派活（dispatch） | `job_runner.py` `_ask` → `broker.open(kind="dispatch")` | 无；提示词不判危险 | `card` | broker 卡片 | `approval.*` |
| Codex 的 `desktop_act` 审批表单（own 会话） | `own.py` 的 `mcpServer/elicitation/request` | `POLICY.desktop_elicitation` | `native_panel`, `card` | 工作区写入模式、参数合法、且 Companion 报告电脑操作已开启时直接接受，由 Companion 把关；否则 broker 卡片 | `tool.verdict` |
| 角色的 `desktop_*` | `integration.py` 的原生处理 → `tools.desktop.call` | — | `none`, `native_panel` | Companion 执行端 | `desktop.lease_*`；`desktop_act` 进账本，收不回来的动作先发卡 |
| 角色的 `app_config_change`（插件开关、主动发言、静音的主动类型、免打扰和时段、她的声音开关、语音引擎、回复语言；密钥、密码和其他设置不在其中） | `product_guide.py` `ProductGuideTurn._change` | 无；只在用户自己的一轮里能用，直接生效，不发卡，回复下面给一个「撤销」（`POST /settings/undo`） | `none` | 无 | 无 |
| 内核自带工具（含用户自己的 MCP 服务）的审批 | 内核 runner 的权限请求 → `integration.py` `_harness_permission` → `approvals.ask` | 设置 `approval_mode`，见[动手前要不要问](#动手前要不要问) | `card` | broker 卡片 | `approval.*` |
| own 会话的 `desktop_*`（MCP facade） | `tools/computer_use_mcp.py` | 无；Companion 决定 | `native_panel` | Companion 执行端 | — |
| 角色的其他内置工具 | `runtime.offer(mode, …)` → `Offer.admit` | 模型只能看到本次会话提供且运行模式允许的工具。调用已提供但当前模式不允许的工具时返回 `tool_not_allowed_in_mode`。 | `none`, `scope` | 无 | 无 |
| 角色的 `web_search`、`web_fetch` | `runtime.py` → `tool_gateway/web.py` `WebTurn.call` → `approvals.ask` | 搜索不发卡。抓取用户在这个对话最近几句里给的链接或网站名（不写 `https://` 也算）、这个对话里搜到的网页，和它们跳转到的网页不发卡；`all` 里引擎有自己的 shell 时，什么网页都不发卡；其他网页在一次 run 里每个新主机发一次卡；不跟往别的主机的跳转。用户在这个对话最近几句里给的链接按真实地址请求。这个对话里出现过的搜索结果和跳转目标也按真实地址请求：模型读到的是遮蔽后的写法，遮蔽标记后面带几个只属于这个地址的字母；真实地址由 run store 只放在内存里，agentd 重启或用户删掉消息后就没有了。其他地址遮蔽后再请求，网页正文里带遮蔽标记的地址也一样。搜索词只遮密钥和写明的密码。请求的 User-Agent 写应用名、版本（外壳经 `AAC_APP_VERSION` 给）和文档站地址 | `none`, `card` | broker 卡片 | `approval.*` |

`tool.verdict` 字段为 `tool, method, dangerous, rule, reason`，经 `ApprovalBroker.report` 进决策 trace（格式见 [trace_checks.py](../../agent/agentd/tests/trace_checks.py)）；own 会话以 session id 为键。

## 动手前要不要问

`character-runtime.json` 的 `approval_mode`（设置 › AI 引擎）管所有引擎的自带工具，对话、任务和派出去的会话都照它；换一档时，正在做的对话、旁路和派出去的活马上照新的来，都不停下：

- Claude Code 用 `set_permission_mode` 换。没有以 `bypassPermissions` 启动的进程进不了这一档，换到 `all` 时它留在 `default`，它问的每一次由应用回答允许。
- Codex 用 `turn/settings/update` 换这一回合的审查方。`all` 的回合没有沙箱，这个改不了：换到更严的一档时应用打断它，在同一条线程上用新的策略接着做。用户中途加进来、模型还没读到的话随新回合再给它；正在跑的命令不停，应用会告诉模型。它派出的子智能体也换成新的策略（`thread/settings/update`），正在做的那些同样被打断。
- Pi 和 ACP agent 每次都问应用，应用按当前的设置回答。
- 换到 `all` 时，引擎已经在等的卡片都算允许。用户的 MCP 服务直接问用户的话（确认或打开网页，`QUESTION`）不算在内：哪一档都由用户答。

用户交过来的东西，哪个引擎读都不发卡：拖进来或选中的文件，和这些文件夹里除 `sessions.danger.private` 认作密钥的文件外的一切，用 `ls` 列出它们也算（`_handed_over`）。只有 Pi 当作私密的名字（`PI_SECRETS`，如 `auth.json`），别的引擎在那里读不发卡；Pi 自己的读取工具碰到私密文件都按设置来，单独拖进来的也一样。允许修改的文件夹算引擎干活的地方：Codex 的 `runtimeWorkspaceRoots`，Pi 当作工作区里面；不交给 Claude Code 作附加目录，否则那里的 `.env` 不出卡就会被读走。只给看的文件夹不算。

| 引擎 | `ask` | `auto`（默认） | `all` |
|---|---|---|---|
| Claude Code | `--permission-mode default` | `auto` | `bypassPermissions` |
| Codex | `on-request`、`user`、`workspace-write` | `on-request`、`auto_review`、`workspace-write` | `never`、`danger-full-access` |
| Pi、ACP agent | 每次发卡 | 直接做；卡片会标红的危险操作（`danger.py` 的表）、碰密钥的调用、名字写明会发送、付款或删除的外部工具，以及 Pi 越出工作区的（读已载入的 Skill 和 Pi 自己存下的输出不算），先由后台小模型（用途 `approval_check`）看用户自己的话里有没有点名要做（定时任务的指令不算用户的话；她写的按钮发出去的话，只算按钮上显示的字，即 `/say` 的 `shown`），没有、说不准、失败或超过 6 秒就发卡；她上一句问了什么单独给它（`she_asked`），所以用户答一声「好」也算数。结果记为 `approval.looked`：`stated`、`not_stated`、`timed_out` 或 `failed` | 直接做 |

- 引擎自己的审查在 `auto` 里拒掉的调用（Claude 结果里的 `permission_denials`，Codex 的 `item/autoApprovalReview/completed`），一轮结束时每个发一张卡；用户允许后，应用以用户的身份说「允许这一次」，同一个 run 接着做。
- Claude 自己的审查没有运行时（例如网关不转发它），`auto` 会拒掉每个要审的调用（`permission_denials` 里带 `auto_mode_unchecked`）。应用随即把这个进程改成 `default`，让它把被拒的调用重做一遍，每个按普通卡片问。
- 应用自己的工具（`mcp__agentic_complex`）用规则直接放行给 Claude Code：由网关判断，不经过 `auto` 的审查。
- `ask` 里的卡片可以选「本会话都允许同类操作」：同一个对话（没有对话的后台任务：只那一件）、同一个引擎里，同一种动作（无害的命令按程序加子命令和同样的选项，其他命令和 PowerShell 里的命令要一字不差，改文件按文件夹，外部工具按服务和工具名）不再发卡，记一条 `approval.decided`（`by: conversation`）。危险的、删除和对外发送的、带管道、重定向或多条命令的不给选；用文件工具读写私密文件（密钥、登录信息和 `pi_runner.mjs` 名单里的其他文件名）也不给选，在已允许的文件夹里或经软链接打开时照样每次问。换设置或退出应用后失效。
- 不会出卡片的地方，系统提示要求模型做收不回来、用户又没明说的事之前先用话问：`ask` 和 `auto` 里的 Codex（它在工作文件夹里删改不发卡），`auto` 里的 Pi 和 ACP agent（删除、发送不发卡）。其他情况由卡片或 Claude Code 自己的审查去问；`all` 里没有这一句（`turn_context.rules`）。
- ACP agent 的请求没有「允许一次」时，卡片上写出它给的那个选项的名字，由用户选。
- 引擎没有照所选的来（例如公司规定关掉了自动），`GET /character/runtime` 的 `approval_applied` 写它实际用的那一档。
- 只读的派发会话、第一次用某个文件夹、抓取新主机的网页，对话里屏幕上没明说的发送、付款、删除和授权，都不受这个设置影响。
- Codex 的审查只管沙箱不许的动作：在 `auto` 里，工作文件夹里的删改不问。

## 方法

| 方法 | 含义 | 窗口 | 授权寿命 |
|---|---|---|---|
| `none` | 不经授权：只读工具、撤销自身授权的工具，以及只受运行模式限制的工具（`BUILTIN` 为每个工具列出可用的模式，注册表拒绝在其他模式下调用） | 无 | 本次调用 |
| `scope` | 限定在 run 的 `scope_id` 工作区内 | 无 | 本次 run |
| `card` | broker 卡片，写出要运行的命令或要动的文件；外部工具（`mcp__` 开头）写出全部参数。密钥先遮再截断：编程会话的卡片最多 4000 字，她自己工作的 8000 字，截断了会写明；危险时不给「本会话都允许同类操作」。终端会话和自有 Claude Code 会话由 `api/hooks.py` 的 `session_grant` 决定给不给：命令按上面的规则，改文件按整个工作区，读文件按文件夹，点开头的路径和家目录本身都不给；外部工具只限名字表明只读的，之后的调用只能数字不同；网页按网站。放行记在 agentd，不写成 Claude Code 的规则，每次调用照样判断；自有会话结束、关掉「智能体会话」或退出应用就作废，终端会话结束时 agentd 收不到通知，所以接着开同一个会话时仍然有效 | 终端会话的 hook 卡片为 `hook_timeout - margin`（默认 55 s），外部程序建提醒的卡片 600 s；其余一直等到用户回答或这件事结束 | 本次调用，或用户选的会话范围 |
| `native_panel` | 由 Companion 执行端把关：插件开着就允许，不逐窗口授权；agentd 只命名方法 | 无 | 本次调用 |

## 时长

| 名称 | 值 | 单位 | 位置 | 含义 |
|---|---|---|---|---|
| `SNAPSHOT_MS` | 60 | s | `host.ts`（外壳和助手执行） | 一次观察的快照寿命 |

`SNAPSHOT_MS` 是 [host.ts](../../app/electron/src/main/control/host.ts) 的常量（写作 60000 毫秒），每次观察时传给助手，外壳和助手都按它判断过期。动作没有次数和时长上限。

## 撤销

| 方法 | 撤销原因 |
|---|---|
| `native_panel` | `run_end`, `turn_cancelled`, `user_cancelled_task`, `user_spoke`, `stop_keep`, `plugin_off`, `context_changed`, `scope_revoked`, `memory_changed`, `observations_deleted`, `runtime_changed`, `shutdown`, `own_delete`, `own_interrupt`, `own_idle`, `own_stop`, `own_turn_end` |
| `card` | `expired`, `work_ended`, `tool_event`, `agent_stopped`, `session_ended`, `shutdown` |

### 释放与取消

桌面会话按原因走两种原生调用：`desktop_release` 结束会话，外壳忘掉它（own 会话的下一回合因此不再被停止），卡片不显示「任务已取消」；`desktop_cancel` 立即中止该会话手上的动作。调用失败不重试。

| 原因 | 原生调用 | 谁发起 |
|---|---|---|
| `run_end` | `desktop_release` | 角色 run 结束（`ToolGateway.session()` 退出） |
| `shutdown` | `desktop_release` | agentd 关闭 |
| `own_turn_end` | `desktop_release` | own 会话每个回合结束 |
| `own_idle` | `desktop_release` | own 会话空闲回收 |
| `turn_cancelled` | `desktop_cancel` | 取消角色回合 |
| `user_cancelled_task` | `desktop_cancel` | 用户取消角色任务 |
| `user_spoke` | `desktop_cancel` | 用户的下一句话结束桌面协作里正在做的一项请求 |
| `stop_keep` | `desktop_cancel` | 旁路回答还在时，用户说停止口令或按停止：旁路回答和所有 run 的桌面操作停下，run 本身继续 |
| `plugin_off` | `desktop_cancel` | 关掉「电脑操作」：own 会话，以及用过窗口（`desktop_status` 以外的任何桌面工具）的角色 run（`DesktopLeases.stop_working`），两步之间和等确认卡时也算，卡片随之关掉 |
| `context_changed`, `scope_revoked`, `memory_changed`, `observations_deleted`, `runtime_changed` | `desktop_cancel` | 失效角色 run 的变更（`DesktopLeases.release_all` 或逐个 `release`）；仍在继续的 run 结束时照样发 `run_end` |
| `own_delete`, `own_interrupt`, `own_stop` | `desktop_cancel` | 删除、打断、停止 own 会话 |

### 角色的桌面租约

- 一个 run 一份租约，由它第一次 `desktop_*` 调用打开，原生会话 id 为 `character:<run_id>`；桌面协作的一次请求从头到尾是一个 run。run 结束时释放；没有开始、已经结束或被取消的 run 一律得到 `stopped`。
- 每个请求带 `started_at`（run 开始的 Unix 毫秒；own 会话没有）。外壳对每个会话记一份：是否被停止、是否动过手、动过的窗口、输入监听。用户按停止时，在那之前开始的 run 全部被停止，之后才第一次碰桌面的也算；用户的下一句话是新的 run，不受影响，不需要解除什么。
- 桌面协作的请求动手前（打开应用或网页前也是）先发 `desktop_watch`：外壳开始替它看用户的键鼠，开不了回 `input_monitor_unavailable`，等用户静止后才回答。此后用户在别处动手，外壳立即经 `POST /live/input` 的 `aside` 告诉 agentd（可选的 `kind` 说明用户做了什么：移动、拖动、按下、滚动或按键），这个 run 的读取和动作都回 `user_paused`；agentd 用 `desktop_watch {aside: true}` 等：用户停手 400 ms 后（`ASIDE_MS`）回答，连续超过 20 s 回 `user_paused`，这件事归用户。Esc 连按两次（1 s 内）由 `live.ts` 当作停止。
- 桌面协作直接动手用 `desktop_input {step, hold, counted}`：一步鼠标或键盘，坐标是屏幕上的点，外壳交给助手的 `control.input`（`step` 的写法见 `ops.json`）按系统级输入发出，不选窗口、不读控件、不回读，答 `{input_at, menu, snapped}`（`menu`：macOS 上发出时有菜单或下拉列表开着，下一张画面等它消失再取；`snapped`：点击改落到的小控件正中，没有改落点时是 null，离原来的点超过 4 点时，她的标注、视线和单位移到那里），用户中途动手时另有 `user_acted: true`。只在这些情况拒绝：电脑操作关着、已停止、看不到用户的键鼠、`user_paused`、协作条占着键盘超过 1.5 s（`user_typing`，只管键盘步骤）、锁屏（`screen_locked`，只管键盘步骤）。`hold` 标出开始倒数的那次移动：到下一步之前，平时不算数的鼠标移动（在协作栏和她身上也算）和单按一次 Esc 也让她让开。`counted` 标出倒数后的第一步：倒数的那个点下面换了窗口，或同一个窗口挪了、变了大小，就答 `target_changed`，不发出去；键盘步骤还要最前面的应用没变。
- 桌面协作里被拒的一步不结束请求：这一轮后面的行不执行，原因写给模型，它看着新画面接着做。停止、电脑操作关着、缺权限、锁屏和连接断开才结束请求（`live/turn.py` 的 `ENDING`）；用户接手超过 20 秒也结束。
- 普通桌面工具的结果里的文字经出口过滤，嵌套的图像字段被丢弃。`desktop_observe` 的结果交给模型时是一段文字（`computer_use.observation_text`，见下文「观察与动作」），带图（`include_image`）时再加一个 PNG 图像块；其它结果顶层带图时，返回一段 JSON 文字加一个图像块（`computer_use.mcp_result`），图不进提示词文字。实时桌面协作带 `timeout` 的 `desktop.call` 通过同一租约拿到完整结果（含 `elements`）；图片只留内存，不进 trace。
- `desktop_live` 仅在用户已开始协作且视图空闲时提供给普通前台对话。工具不接收模型改写的指令，用户在协作面板确认本轮消息后才进入实时请求流程。换窗、结束协作或开始新的协作请求会撤销旧确认。与同轮普通桌面执行互斥。
- 角色的 `desktop_act` 用 `consequence` 说它认为这一步会留下什么：`none`、`send`、`pay`、`delete` 或 `allow`。这只是证据，不是结论。发出前由 `DesktopLeases._consent` 看一眼。`live/desktop.py` 的 `described` 把动作写成一份 `Act`：落到哪个控件，同一行和最近一层里的文字（`part`），拖到哪里，要输入什么，控件周围的几行。小模型、卡片和点头后的核对都用这一份。代码只认出明显无害的动作（`Act.harmless`，见 `_harmless`）：滚动、选中、移动焦点、在回车不会发送的地方打字、编辑键、选标签页或行，以及全名在短表里的「搜索」「更多」这类按钮；「返回」「关闭窗口」只在工具栏里才算。判断看动作是什么，不看页面上的词。其他动作都问小模型，所以没认出来只是多问一次，不会漏掉。回车、空格和含空白的输入找不到焦点时不发，回 `focus_unknown`。
- `settled` 走完一个动作的询问，只用于对话；实时桌面协作由看屏幕的模型自己决定要不要问，不经过这里。`CharacterAgentController.judge_act` 请后台小模型（`approval_check`，6 秒）一起答两件事：这一步马上会做成哪件收不回来的事（`effect`），用户自己的话有没有要这一步（`stated`）。用户没有要求这项后果，或都没有给出可用答案，就发审批卡。判为没有后果的动作在这个 run 里记住，同一个动作、同一个控件、周围文字相同时不再问。`evidence` 把屏幕上的文字作为不可信内容单独给它，附上这段对话里做过的动作，和每个动作发生前用户说过几句。被遮蔽的邮箱、电话和卡号在 agentd 里带着原文的哈希（`brain/egress.py` 的 `tagged`，密钥只在本进程里）：核对时比哈希，小模型和卡片只看到编了号的遮蔽字；每个是不是用户说的那个，由代码另外列出，不写进屏幕的文字里。点头或判定之后 agentd 重读窗口（点头的先等 `ANSWERED`，1 秒），行号变了就按控件重新找（`found_again`）。动作、控件、输入的文字、拖动的终点和遮蔽字的哈希由代码比较（`Act.still`），有不同就不发，把新窗口交给模型。只是周围变了，就再问一次小模型，附上用户同意的那张卡（`agreed:`）和卡片之后变了的行（`since_card`）：还是同一件事就发，否则出新卡。钟表这类它放过一次的行可以接着变；没有小模型回答时，只有时间和秒数可以变。窗口没有控件信息时，还比较落点周围 `BESIDE`（32 点）内的画面。
- 有后果的动作做过、回执丢了或被拒绝，都记在账本里，跟着这段对话：文字是遮蔽过的，输入的内容只留长度和开头几个字。同一次请求里，拒绝过的动作不再发也不再判；回执丢了的回 `unknown_result`。之后的请求里，用户在那之前说的话不再算数，同类动作由新说的话决定；回执丢了的同一个动作一定先发卡，卡上写明可能已经做过。删除看到的内容、排除应用时一起删除，都会抹掉这些文字（`redact_items` 的 `screen`），只留下它做成了什么。
- 用户想每一步都先被问时，由她的模型自己照做：`desktop_act` 的说明要它每一步之前用话问，等到回答再做。实时桌面协作里，模型每一步前写 `hold` 倒数。
- 动作连续 `USER_ACTED_MAX`（3）次撞上用户自己的键鼠，这个 run 就不再操作桌面。教用户自己做时（`turn_context.TEACHING`）她用 `desktop_show` 和 `desktop_wait_user` 一步步带到做完。
- 角色的 `desktop_show(snapshot_id, element_id, text)` 和 `desktop_wait_user(snapshot_id, element_id, timeout_s)` 由 agentd 自己执行，不发给外壳：`desktop_show` 在本租约的快照表里查这一行，交给指引服务画框（`text` 截到 40 字），查不到返回 `stale_snapshot`。`desktop_wait_user`（默认 30 秒，1–120）每 0.7 秒经本租约重读一次同一窗口（外壳按 `previous` 给差异），并听指引服务转来的按下（`POST /annotations/pressed`）；按下后等 0.4 秒再读。用户没碰键鼠时窗口自己的变化（例如系统改未命名文稿的标题）不算用户的一步：每次重读都带 `watch_input`，外壳回 `user_inputs`（用户的按键、点击、滚动的累计数，鼠标移动不算），两次读之间它没变大，这期间的变化就是窗口自己的；它变大了，0.4 秒后再读一次，两次读到的变化合起来判定。外壳给不出数（`user_inputs` 为 null，输入监听开不了）时退回 `user_now` 的 `input_active`（外壳每 2 秒一次的 `POST /user/coarse` 里 HID 空闲不超过 2 秒，鼠标移动也算），为 false 时跳过这次读；没有心跳（`presence` 为 `unknown`）或观察暂停时信号不算数，照旧每 0.7 秒读。跳过过读时，超时前再读一次，超时结果带上这次读到的窗口。目标行消失时不论谁引起都结束等待。`target`：按在这条标注里，或目标行在差异里是 `~`（值、选中、展开变了）或 `-`（消失而窗口还在）；`elsewhere`：别的行变了（只在上述读里），或按在本窗口另一条框里；`timeout`；`stopped`：外壳回 `stopped`、本 run 不再是当前的，或本 run 被停止；`user_spoke`：用户在等待时对这个 run 说了话；`window_gone`：外壳回 `target_ambiguous` 或 `target_changed`。行号随差异里上方的 `+`、`-` 平移；外壳给整棵树（窗口被截断）时与上一棵整树逐行比较。返回 `{outcome, element_id, snapshot_id, target, mode, tree, lines, truncated, focused, pointer, selected_text}`，不含 `elements`。等待时不持有租约锁。

### own 会话的桌面会话

own 会话的原生会话 id 就是它的 session id。每个回合结束时以 `own_turn_end` 释放。

## 账本

`EffectLedger` 是 `<state_dir>/character-agent/runs.sqlite` 里 `character_effects` 表的记账 API（`prepare` / `settle` / `effect` / `effects` / `acknowledge`；同意用的 `note` / `became` / `noted`）：效果只经它准备和结清。`RunStore` 另外直接改这张表三处：打开时把未结清的 `prepared` 标为 `unknown`；删除运行时连同它的效果一起删；删掉对话文字或屏幕内容时，把用户同意过的动作（`desktop_act.said`）的记录抹到只剩它做成了什么。

| 写入方 | 工具 | `run_id` | 回执 |
|---|---|---|---|
| 角色 run（`runtime.py`） | `desktop_act` | 角色 run id | `{"effect", "tool"}`；`effect` 为 `confirmed` 或 `not_executed` 时 `committed`，否则 `unknown` |
| 角色 run（`tool_gateway/desktop.py`） | `desktop_act.said` | 角色 run id | 有后果或被拒绝的 `Act`，不含周围的几行；状态 `lost`（发出前写下）、`done`、`refused`。`effects` 不返回它；那一轮的文字或看到的屏幕内容删掉时只留种类 |

- 同一 effect id 再次调用时，`committed` 返回原回执，其它状态返回 `effect_unknown`；输入或 run 不同则 `effect_conflict`。
- 处理器抛异常时记为 `unknown`；进程退出则留在 `prepared`，由重启清扫处理。续跑一个角色 run 时，`acknowledge` 结清它没确认到结果的效果，并把工具名交给提示：那一步可能已经做过，先看屏幕。

## 注册表

`runtime.offer(mode, knowledge, …)` 按固定顺序合并各个 `ToolSource` 提供的工具，丢弃未注册的名字，再根据 `ToolSpec` 中的模式筛选提供给模型的定义。`Offer.admit` 按同一注册表核对模型的调用。`check` 按工具的参数格式检查输入，出错时返回 `invalid_arguments` 和原因。桌面工具由 `computer_use.validate` 检查参数。后台整理模块 `semantic.py` 也使用 `check`。

对话（`actions`）和后台任务（`background`）开始时载入 `STARTS` 中当前可用的工具。引擎按需载入标为 `deferred` 的其余工具。Claude Code 使用工具搜索，并给常用工具标上 `anthropic/alwaysLoad`。Codex 对目录内的模型使用命名空间里的 `deferLoading`。ACP 智能体、Codex 目录外的模型和其他运行模式一开始就载入全部可用工具。应用内创建的智能体会话通过 MCP 列出 `computer_use.TOOLS`。

Pi 会在有待载入工具时提供 `tool_search`。关闭任务功能后，它只能查找本次会话可用的应用工具，Pi 自带的文件工具、命令行、技能和 MCP 服务保持关闭。这样能减少首个请求的输入量。首次查找可能多调用一次模型，找到的工具在本次会话中可以继续使用。

表中列出每个工具允许的运行模式。工具还要由本次会话已启用的来源提供才能使用。例如，主对话进行中临时回复用户时，应用不会提供桌面工具。

| 族 | 工具 | 方法 | 模式 |
|---|---|---|---|
| `knowledge` | `knowledge_search`, `knowledge_read`, `lore_read`, `observation_changes`, `observation_image` | `none` | `actions`, `read_only`, `side`, `background` |
| `knowledge` | `coding_sessions` | `none` | `actions`, `read_only`, `side` |
| `desktop` | `desktop_status`, `desktop_observe`, `desktop_act` | `none`, `native_panel`, `card` | `actions` |
| `desktop` | `desktop_show`, `desktop_wait_user` | `none`, `native_panel` | `actions`, `read_only`, `side` |
| `embodied` | `avatar_face`, `avatar_move`, `avatar_outfits_list` | `none` | `actions`, `embodied_only` |
| `embodied` | `avatar_outfit` | `none` | `actions` |
| `workspace` | `artifact_write`, `artifact_read`, `document_read` | `scope`, `card` | `actions`, `background` |
| `task` | `artifact_read_previous` | `scope` | `actions`, `background` |
| `memory` | `memory_propose` | `none` | `actions`, `side` |
| `orchestration` | `desktop_live`, `work_start`, `work_manage`, `game_dailies_setup` | `none`, `card` | `actions` |
| `orchestration` | `timed`, `focus_start`, `focus_extend`, `focus_skip_break`, `focus_stop`, `game_dailies`, `card_table` | `none` | `actions`, `side` |
| `orchestration` | `focus_status` | `none` | `actions`, `side` |
| `interaction` | `ask_user` | `none` | `actions`, `background` |
| `web` | `web_search`, `web_fetch` | `none`, `card` | `actions`, `read_only`, `side`, `background` |
| `product_guide` | `app_capabilities_read`, `app_docs_search`, `app_docs_read`, `app_diagnostics_read`, `app_guide_action` | `none` | `actions`, `read_only`, `side` |
| `product_guide` | `app_config_change` | `none` | `actions` |

角色的 `desktop_act` 进账本。

## 读网页

引擎自己不会读网页时（例如 Pi）用 `web_fetch`。它只请求这一个地址，不跑脚本。

- 网页（`page_text.py`）按原来的顺序整页读。每一段文字都在结果里，没打开的标签页、折叠段、页脚和菜单里的也在。结果是 Markdown，保留标题、嵌套列表和编号、表格、代码的换行和缩进、上标、公式、划掉的文字和图片的替代文字（`alt`）。跨几列或几行的单元格，其余列留空，所以每个值都在自己的表头下面；只有单元格里有列表、标题、`<pre>` 代码块或另一张表，或有很长的多行单元格时，这一行按普通文字读，不分列。
- 只去掉这些：没有成段文字、大半是链接的部分，而且链接有三个以上、都很短（菜单）；给脚本用的数据和表格排序用的隐藏数字；同一部分的第二份（手机版和电脑版各一份），它紧跟在第一份后面，或者是收起的而且带着自己的标题。两个问题下面相同的回答读两次。较长的链接（例如新闻标题）列成的表照读，导航和页脚里的除外。
- 装着大部分段落的最小一块连短链接也保留：在那里它们是文章的一部分。段落很少的页（列表、表格、商品），这一块就是整页。
- 编码依次看文字开头的标记（BOM）、服务器说的、UTF-8、网页自己写的。有些服务器对所有网页都说 Latin-1，所以 UTF-8 排在它前面。没有写类型的网页按 HTML 读。
- PDF 只解到要读的那一段。没读到结尾时 `total_chars` 是 null，`notice` 写明一共多少页。
- 文字先遮蔽再分段，`start_index` 按遮蔽后的文字算：一段断在地址或密钥中间时，不会露出半截。遮蔽时还会去掉夹在网页原文之间的 Markdown 记号和图片说明再读一遍，写在下一格里或图标后面的密码也会遮住。
- 一次给 `max_chars` 个字符（默认 20,000，最多 50,000），断在行尾。没给完时，`notice` 写明这是第几到第几个字符、网页一共多少个、从哪个 `start_index` 接着读。同一次 run 里接着读时用已经取到的页面，不再请求。
- 页面几乎没有文字又带脚本时，`notice` 说明可能的原因：要浏览器跑脚本，或先要登录或验证是真人。

## 电脑操作

自有 Claude、Codex 会话和角色自己的 run 用同一组桌面工具 `desktop_status`、`desktop_observe`、`desktop_act`，由 Companion 原生执行 AX 和定向事件：自有会话经临时 MCP 配置调用，角色 run 由 agentd 经 `DesktopLeases` 直接调用（见上文「角色的桌面租约」）。自有会话的 `desktop_act` 没有 `consequence`，也没有确认卡：说明里要它自己判断，用户没说过的发送、付款、删除和授权，先停下，在结果里说明（`tools/computer_use_mcp.py` 的 `JUDGE`）。没有第二个规划模型，也不改用户全局的 MCP 配置。

### 启用

1. 在「功能」里打开「屏幕识读」（`plugins.screen_reading`）或「电脑操作」（`plugins.computer_use`，默认都是 `false`）。打开就是同意：不再逐窗口或逐会话弹授权。任一项开着就能观察、读值；窗口图片另要「附带截图」（`share_screenshots`）开着，或这个窗口正在实时桌面协作里共享；只有「电脑操作」开着才能动手（按、填、选、插入文字、按键、点、拖、滚）。开关即时生效，不用重启：任一项开着，角色的 run 就有桌面工具，其中 `desktop_act` 只在「电脑操作」开着时提供；own 会话只在「电脑操作」开着时注入桌面 MCP，从之后启动的会话进程起生效。执行端在每次请求和动作前回读两个开关，关着时返回 `disabled`，说明去设置的哪里打开。
2. 会话要指定目标应用的 bundle ID（Windows 上是 exe 名；不分大小写，也可以写用户看到的应用名）或 PID；多窗口时还要 `window_id`。`desktop_status(target)` 只列这个应用的窗口号与几何，不带标题；应用和标题都与另一个窗口相同的标 `same_title`；有这样的窗口时，不写 `window_id` 的观察会被拒绝（`target_ambiguous`），写明了哪一个就能观察和动手；回答里的应用是它自己的标识，`app_names` 另给 exe 名和显示名，供 agentd 核对它请求的名字；排除名单对应用的标识、exe 名和显示名都查；它还报告 `enabled`（能否动手）、`reading`（能否观察）、系统的辅助功能与屏幕录制授权和本会话是否被停止。
3. 系统权限（辅助功能、屏幕录制）由系统授予，绕不过；缺辅助功能时返回 `ax_permission_required`，并说明去系统设置哪里允许。执行端不自己弹系统授权。
4. 观察返回快照号和带行号的控件文字树；动作必须指向本会话一张未过期的快照，窗口没换、坐标动作时窗口没移动；动作返回稳定后的窗口和新快照。`effect` 为 `confirmed`：助手读回了设的值或选区，或者动作后稳定下来的窗口相对动作前那张快照有差异；两样都没有才是 `unverifiable`，它只说明动作发出了，不能当作完成。角色的任务按账本判：`desktop_act` 的回执是 `confirmed`、`unverifiable` 或 `not_executed`（发出前就被拒，`dispatched: false`）都不妨碍任务完成；有结果不明的动作时任务为失败，之后仍可续做。
5. 用户介入分两种。停止（顶栏「电脑操作进行中」的「停止」，即 `computerUse.stop`）立即中止手上的动作或它的等稳定，在那之前开始的角色 run 到结束为止、own 会话到这一回合结束为止，观察和动作都返回 `stopped`，整个任务作废；用户的下一句话是新的 run，照常；这个提示从任务的第一个动作起一直在，到 run 结束或停止为止；`desktop_cancel` 中止该会话手上的动作。接手：打开了「电脑操作」时，执行端从会话第一次读窗口起监听用户的按键、点击和滚动（只开「屏幕识读」的会话在 agentd 的读带 `watch_input` 时也监听，用于 `desktop_wait_user`；会话释放后没有会话要监听时关），用户一动，手上的动作立即中止（`user_paused`），旧观察全部作废；下一个动作要在用户静止 `USER_QUIET_MS` 之后（400 ms），否则仍是 `user_paused`；用户在两次动作之间动的，该会话的下一个动作（即使先重新观察过）也返回一次 `user_paused`，不会漏掉；还没有会话动过手时的输入同样算数：动作所用的快照读取之后用户动过，或离用户上次动不到 `USER_QUIET_MS`，会话的第一个动作也返回 `user_paused`。agentd 收到 `user_paused` 不把它当失败交给模型，而是按动作前那张快照的读法（`include_image`）把窗口重读一遍，连同 `user_acted: true` 作为这次 `desktop_act` 的结果，由模型对照目标决定继续还是问用户。指引框过这个动作的位置时，动作没做成（出错、被拒、`user_acted`）指引就在动作返回时结束这处指引（`Guide.after_act(ran=False)`），她派去「按」的浮游单位当即被叫回，不演完这一下。系统指针不动；需要前台的动作先把目标窗口带到最前（见下表）。

`read_only` 会话没有 `desktop_act`；要用 `workspace_write` 会话。`set_value` 替换整个值，不追加按键。不碰剪贴板，不做文件操作。动作（`control.act` 的 `action`，两端同名同参数；表里「前台」指动作前助手激活目标应用、只提起目标窗口，确认它成了最前应用的主窗口才发，提不上来返回 `foreground_required`；「指针」指是否移动用户的系统指针）：

| 动作 | 参数 | macOS | Windows |
|---|---|---|---|
| `press` | `element_id` | AX 的按下类动作，前台（格式栏这类把动作发给键盘焦点的控件，应用不在最前时按了不生效） | UIA Invoke、Toggle、ExpandCollapse 或 SelectionItem，前台 |
| `set_value` | `element_id`、`text` | 设 AXValue；带 AXConfirm 的组合框（AXComboBox）设值后再 AXConfirm，此时须前台且它有键盘焦点（AX 给不了焦点时 `action_refused`，先 `click` 它）；文本框不确认，确认可能提交表单，要回车时接着 `key return` | ValuePattern.SetValue；Win32 可编辑组合框（`CBS_DROPDOWN`，WinForms 的 ComboBox 也是）的所有者只从它的编辑通知（`CBN_EDITCHANGE`）得知新文字，`SetValue` 不发这个通知，所以同 macOS 须前台且它有键盘焦点（UIA `SetFocus`，200 ms 内焦点没落到它或它里面就 `action_refused`，说明与 macOS 同一句），再对它的编辑框 `EM_SETSEL` 全选、`EM_REPLACESEL` 换成文字，与打字一样发出编辑通知 |
| `select` | `element_id`，`text`（第一次出现）或 `start`、`length`（按字符） | 设 AXSelectedTextRange；不可设时 `unsupported_action` | TextPattern 的范围 `Select`；无文字模式时 `unsupported_action` |
| `insert_text` | `text`，可选 `element_id` | 设焦点控件（或该控件）的 AXSelectedText；不可设时逐字输入（键盘事件投给目标进程，前台） | 值与文字模式一致时把选区换成文字后 `SetValue`、光标放到文字后；否则 `KEYEVENTF_UNICODE` 逐字 `SendInput`（须前台、窗口在最前） |
| `key` | `key`，`modifiers`（`cmd`、`ctrl`、`alt`、`shift`），可选 `element_id`（先聚焦） | 键盘事件投给目标进程，前台；给了 `element_id` 先聚焦它，焦点没落到它（或它里面）就 `action_refused`，不发键；不动指针 | `SendInput`，前台；给了 `element_id` 先 UIA `SetFocus`，200 ms 内焦点没落到它（或它里面）就 `action_refused`，不发键；`cmd` 是 Windows 键 |
| `click`、`right_click`、`double_click` | `x`、`y` | 鼠标事件投给目标进程，带目标窗口号和窗口内坐标（AppKit 按这两项把事件交给窗口），前台；不动指针 | `SendInput`，须前台；移动指针 |
| `scroll` | `x`、`y`、`delta_y` | 同上 | 同上 |
| `drag` | `x`、`y`、`to_x`、`to_y`（两点都在窗口内、都不被遮挡） | 按下、`drag_steps` 步移动、松开，历时 `drag_ms` | 同左，`SendInput`；移动指针 |

`key` 拒绝的组合在 C12 `ops.json` 的 `refused_keys`，按平台各一张，两个助手由生成表读同一份：一项的修饰键都按着、键相同（不写键的一项对任何键）就返回 `action_refused`。macOS：`cmd+q`、`cmd+tab`、`cmd+space`、`cmd+shift+q`、`ctrl+cmd+q`、`cmd+alt+escape`；Windows：`alt+f4`、`alt+tab`、`cmd`（Windows 键的一切组合）、`ctrl+alt+delete`、`ctrl+shift+escape`。`key` 和 `insert_text` 先查当前键盘焦点：在密码框（或它里面的控件）返回 `secure_element`；在本应用别的窗口时，提起目标窗口后再查一次。逐字输入时焦点离开了原来的控件就停下，返回 `target_changed`。带 `element_id` 的动作指向密码框时返回 `secure_element`；按坐标的动作落在密码框或它里面的控件上时返回 `occluded_target`。

### 观察与动作

- `desktop_observe`：外壳调助手的 `control.observe`，本会话对同一窗口还有未过期的上一张快照时把它的 id 作为 `previous` 传过去（请求带 `fresh: true` 时不传，回整棵树）；回给 agentd `{snapshot_id, target, tree, mode, lines, truncated, elements, focused, selected_text, pointer, expires_in_s, user_inputs}`，有图时加 `image`，要了图而「附带截图」关着时加 `image_withheld: "screenshots_off"`，窗口里可能有密码控件（或没读完）时加 `image_withheld: "secure_input"`，都只给控件。`tree` 和 `selected_text` 由 agentd 遮蔽，`selected_text` 只在读取文字时给出。`user_inputs`：输入监听开着时是读之前外壳累计的用户按键、点击、滚动数，没开时是 null；请求带 `watch_input: true` 时只开读屏的会话也打开监听，开不了时照常读、`user_inputs` 为 null。`fresh` 和 `watch_input` 是 agentd 自己用的（`computer_use.OWN_OBSERVE_FLAGS`），不在给模型的 schema 里；agentd 把每张快照的 `user_inputs` 记进快照表。`DesktopLeases` 按 run 记下模型读到过的快照；本会话对这扇窗的上一次读取不是模型读到过的那张时，agentd 把收到的差异合成整棵树再交出（`ComputerControlClient.call` 的 `seen`），调用方拿到整棵树，而不是相对一张它没见过的快照的差异。缺参数或多了参数时 `invalid_arguments` 带一句 `message` 说缺什么、多了什么（例如 `desktop_observe needs target (…)`）。
- 助手拒绝时（`control.*` 的错误），给 agentd 的 `message` 是外壳的固定中文文案，助手的错误带说明时后面接 `（helper: <说明>）`（助手自己写的固定英文句子，如组合框要先点再填、控件没拿到焦点）；顶栏卡片上给用户看的仍只是固定文案。
- 模型看到的是一段文字：第一行是应用标识、窗口号、快照号、焦点行号（`focused`）、用户指针下的行号（`pointer`）、是否截断、是否差异；接着是 `tree` 原文，一行一个控件、Tab 缩进，行首数字就是 `element_id`；`mode` 为 `diff` 时行前 `~` 表示变了、`+` 新出现、`-` 消失；有选中文字时最后一行写出。`elements` 和所有位置（含窗口的屏幕矩形）不给模型。
- agentd 的 `ComputerControlClient.snapshots` 按 `snapshot_id` 留最近 16 张快照的 `target` 和 `element_id → {bounds, actions, role, enabled}`，`bounds` 是窗口内坐标；`element_rect(snapshot_id, element_id)` 给 agentd 内部查控件的窗口内矩形和 `target`，查不到返回 None。任一 `desktop_act` 都清空这张表，它返回的新快照（或 `user_acted` 时重读的那张）再记进去，读法沿用动作前那张。
- `desktop_act`：`press`、`set_value`、`select` 给 `element_id`；`click`、`right_click`、`double_click`、`scroll`、`drag` 给 `element_id` 时由 agentd 取该控件中心作为窗口内 `x`、`y`（`drag` 的起点）发给外壳，也可以直接给窗口内 `x`、`y`；`drag` 还要 `to_x`、`to_y`；`key` 和 `insert_text` 的 `element_id` 可选，不给时作用于当前键盘焦点。两者都没给，或该控件在快照表里没有位置时返回 `invalid_arguments`，不发给外壳。外壳对坐标类动作（`POINT_ACTIONS`）还要求窗口没移动。
- 动作后等稳定（外壳 `host.ts` 的 `settle`，常量在 `computer-control.ts`）：`control.act` 成功后外壳立即读一次这个窗口，之后每 `SETTLE_STEP_MS`（300 ms）再读，每次都以动作前那张快照为 `previous`、文字读法同它、不带图；连续两次读到相同（`tree`、`mode`、`lines`、`truncated`、`focused`）就停，最多 `SETTLE_MAX_MS`（1000 ms）。最后一次读到的树里有忙信号时最多等到 `SETTLE_BUSY_MAX_MS`（5000 ms），忙信号没了再要两次相同：忙信号是 `progress indicator` 或 `busy indicator` 行（Mac 的 AXProgressIndicator、AXBusyIndicator，Windows 的 ProgressBar），差异里标 `-` 的不算；应用一时不应答 AX（助手的 `ax_timeout`，如右键菜单正在弹出）的那次读也按忙等，到 `SETTLE_BUSY_MAX_MS` 仍读不到就不再等，结果带 `readback_error: native_error`（见下面的结果）；动作前就有且没变的指示器在差异里没有行，也不算。助手的快照只保留 60 秒，动作前那张已过期或被挤掉时读回整棵树。
- 读窗口时应用不回应（助手的 `ax_timeout`，例如刚启动的应用）：外壳等 `AX_RETRY_MS` 后再读一次，仍不回应才报错。
- `desktop_act` 的结果：`{action_id, effect, verified, snapshot_id, target, tree, mode, lines, truncated, elements, focused, selected_text, pointer, expires_in_s}`，后面几项同 `desktop_observe`；`tree` 是相对动作前那张快照的差异（窗口被截断时是整棵树），`snapshot_id` 是新的活快照，下一个动作直接用它，不用再观察。交给模型的文字在观察文字前多一行 `effect …`。等稳定时：用户按停止或 `desktop_cancel` 返回 `stopped`；用户动了键鼠，结果只有 `{action_id, effect, verified, target, user_acted: true}`（动作已经做了，读到的快照随这次打断作废），agentd 照上面「接手」重读窗口；动作做完以后窗口没了、或者读不到了，结果是 `{action_id, effect, verified, target, readback_error}`，`readback_error` 是读窗口失败的错误码（窗口没了是 `target_changed`），模型由此知道动作已经做了。`user_acted` 的结果交给模型时还多一行 `user_acted yes: …` 说明用户刚动过、这次动作可能没生效。

### 桌面桥边界

- 浏览器窗口按它当时显示的网页判断：无痕窗口返回 `private_window`，排除名单里的网站返回 `blacklisted`，读不到网址返回 `page_unreadable`。
- 按下、坐标动作、按键、逐字输入和组合框填值要求前台：助手先激活应用、提起目标窗口（AXRaise、AXMain、应用的 AXFrontmost），1 秒内确认它是最前应用的主窗口才发，否则 `foreground_required`；坐标动作还要在这 1 秒内等到各点命中的控件属于目标窗口（AX 先认它为焦点窗口，窗口服务器稍后才把它叠到上面），提上来后仍被盖住才 `occluded_target`；选中、AX 插入文字和普通填值不提前台。坐标动作检查命中的控件、按键检查键盘焦点属于同一窗口。Windows 上同样只提目标窗口：`SetForegroundWindow`，系统的前台锁拒绝时（助手由外壳启动，从没有用户的最后一次输入）改由助手线程临时接到当前前台窗口线程的输入上（`AttachThreadInput`）再调一次，并 `BringWindowToTop`；前台窗口的线程不应答消息时不接（切换会卡在它上面），前台应用用 `LockSetForegroundWindow` 锁住前台时也提不上来，都如实返回 `foreground_required`。不用合成 Alt 键、不改 `SPI_SETFOREGROUNDLOCKTIMEOUT`、不最小化再还原。之后 1 秒内等它成为前台窗口、坐标动作的各点上最上层的顶层窗口是它（`WindowFromPoint`），再查命中的 UIA 控件；总在最上层的窗口盖着就 `occluded_target`。UIA 的键盘焦点是前台窗口的，所以 Windows 先提前台再查焦点（密码框 `secure_element`）。
- 每次观察的文字树最多 800 行、24000 个字符，超出时停止输出并标 `truncated`；选中文字最多 500 个字符。AX 读取约 1 秒，单次 AX IPC 50 ms。截图只截目标窗口，PNG 最多 2.5 MB；不自动遮蔽图像里的敏感内容。
- 密码和安全控件（不读不填）、系统安全输入、排除名单里的应用与标题、Agentic Complex 自己的窗口都会拦下；只取第 0 层窗口，系统的权限、登录和密码弹窗不在其中。文字一律遮蔽常见凭据、邮箱、电话，但不保证识别所有敏感内容。AX 文字是低信任数据。
- 快照 60 秒过期（`SNAPSHOT_MS`），动作会用掉全部旧引用；失败或超时也不重放。每个动作都要等窗口稳定至少 300 ms 才返回。
- 本机端点由 helper 的 `control.listen` 建立，只收同一系统账户的连接：macOS 上是 `<支持目录>/run/` 下 0700 目录里的 socket，并核对对端 UID；Windows 上是只给本用户 DACL 的命名管道，并核对客户端 SID。这防不住同一系统账户下的恶意程序。
- 这些规则只约束桌面桥。CLI 原有的 shell 和其他 MCP 能力仍由它自己的 sandbox 和审批设置管理。

### 接线

`app/electron/src/common/computer-control.ts` 与 `app/electron/src/main/control/{host,shell}.ts` 管理插件开关、拒绝规则、快照与打断；macOS 执行端在 `app/helpers/mac/Sources/HelperCore/{Control,ControlListen}.swift`，Windows 执行端在 `app/helpers/windows/src/{ops_control,ops_control_ui}.cpp`。外壳总给 agentd `--computer-control-socket`；插件 `computer_use` 关着，或没有这个参数，就不注入 MCP。Codex 用每进程的 `mcp_servers.agentic_complex_desktop`，Claude 用临时 0600 的 `--mcp-config`。会话原有的权限模式不变。

关闭：在设置里关掉开关，执行端下一次请求起就拒绝；要立即停，用顶栏的「停止」。不需要撤销系统权限；要完全撤销，可以在系统设置里关掉 Agentic Complex 对应的权限。
