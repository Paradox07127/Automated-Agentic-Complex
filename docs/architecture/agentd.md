# agentd

[English](agentd.en.md) · [文档索引](../README.md)

agentd 是角色一侧的后台服务，Python 3.12 实现，只监听 127.0.0.1。它读 Claude Code 和 Codex 的会话日志、接收 Claude 的审批 hook，维护多会话登记和焦点，代理 Claude 的审批，向角色进程推行为与意图，并运行角色的对话、任务、记忆和观察。HTTP 路由登记在 `route_registry.py`，工具授权见[工具网关](tool-gateway.md)。

## 概述

- 依赖在 `agent/agentd/requirements.txt`（HTTP 客户端 `httpx`、OIDC 校验 `PyJWT`）。
- agentd 读取 Claude Code 和 Codex 的会话日志。子智能体各写一份日志，步骤算在父会话里，收到的指令不算用户的话。用户可用 `tools/install_hooks.py` 安装 Claude Code 审批 hook（见「hook 安装」）。在功能页卸载它或关闭「智能体会话」时，agentd 移除这条 hook。用户关闭「外部智能体接入」时，agentd 还会从受支持的客户端配置中移除指向本应用启动器的 MCP 条目（`daemon/client_entries.py`）。
- 外壳直接启动它的 `server.py`，用 `--parent-pid` 给出自己的进程号；单独运行时在仓库根目录执行 `agent/.venv/bin/python3 agent/agentd/server.py --port 48820 --state-dir /tmp/agentd-state`（端口别用外壳占着的 48800）。

## 代码结构

新模块放进所属的领域包；根目录只收包外有东西按路径或顶层模块名引用的文件。代码分三层：入口 `server.py` → `daemon/` 和 `api/` → 各领域包 → `infra/`。领域包里的新代码不导入 `daemon/`、`api/`。现有的例外：`character_agent/`、`observation/`、`plugins/` 从 `daemon/` 取常量、`Message` 和会话的名字与状态，`character_agent/services/table_tool.py` 用 `api/play.py` 开牌桌和离桌。`infra/` 不导入上面任何一层。

| 包 | 内容 |
|---|---|
| `api/` | `handler.py` 的 `parse_request` 检查请求，`_dispatch` 把请求交给 `route_registry.py` 登记的处理函数。按用途拆分的模块包括 `hooks`、`sessions`、`memory`、`observation`、`speech`、`settings`、`plugins` 和 `inbox`。`views.py` 提供共用视图与字段检查。`integration.py` 处理外部智能体的 `/integration/*`，`play.py` 处理 `/play/*` |
| `daemon/` | `main.py`（启动顺序、服务循环）、`arguments.py`（命令行参数），以及每个启动部分一个的 `start_*.py`；`agentd_server.py` 的 `AgentdServer`；按关注点分开的 mixin，例如 `announce`、`turns`、`speech_control`、`context`、`switches`、`ingest`、`character_switch`、`rituals_glue`、`memory_sync`、`tracing`、`diagnostics`、`lifecycle`；桌面的未读与信箱里的消息（`inbox`）和卡片栈（`stack_view`）；`agentd-error.jsonl` 的写入（`error_record`）；共用常量 `constants.py` |
| `infra/` | SQLite 存储、表结构与重置策略（`store`）、0600 令牌文件（`tokens`）、系统凭据存放（`secrets`）、状态路径（`paths`）、动作与动捕服务的 HTTP 请求（`service_http`）、提示里的本地时间（`localtime`）、平台差异（`platform/`） |
| `sessions/` | 会话日志（`logs`、`claude_log`、`codex_log`）、事件归一化（`events`）、会话登记（`registry`）、审批与危险判定（`approvals`、`danger`）和自有会话（`own`）。派活入口在 `character_agent/job_runner.py` |
| `observation/` | 注意力时间线与黑名单、截图与看图（`capture`）、隐私与授权（`privacy`）、用户此刻在做什么的唯一判断，连同用户是否在场和角色舞台（`user_now`），它所在的窗口与会话（`activity`）、桌面时间线（`timeline`）、「一起看」选中的窗口（`watch`，只在内存里；窗口还在不在由外壳经 `POST /watch/seen` 报）、画面何时换了一场（`watch_moments`）、反复识别出的字幕怎么合成一句（`captions`）、桌面呈现、空间行为与朝向 |
| `personal/` | 事实记忆、个人时段、聊天记录与对话、提醒和定时任务（`timed.py`）、早安与生日问候、工作记忆、按意思比较两段文字（`meaning.py`） |
| `character/` | 行为 tick（`behavior`）、她的心情（`mood`）、她和用户最近一起做了什么（`together`）、此刻能不能说、响、看屏幕（`moment`，各处都问它）、某一类话现在能不能说（`gate`）、她主动说的一切（`thoughts`，智能体会话和重复的事由 `signals` 告诉它）、她看「一起看」的窗口（`viewer`：外壳每秒报一张 128×72 灰度图，它决定何时要字幕、何时要一张四格图去问模型，并记下看到的，供表情、开口和对话用；只在内存里）、互动档位（`interactions`）、给外壳的编号事件（`feed`）、给外部程序的事件和控制（`outside`）、角色绑定和动作图、mod 设置路由 |
| `voice/` | C2 语音转发（`speech`）、按分句切回复（`clauses`）、声音来源、语音测试 |
| `components/` | 可下载组件：目录（`index`）、已装组件的存放处与安装任务（`store`）；路由在 `api/components.py` |
| `piloting/` | 代替她回答用户的外部程序：共同的接口和被允许的程序（`pilot`）、用户添加的机器人（`bots`）、两种机器人的客户端（`onebot` 主动连框架的 OneBot v11 反向 WebSocket，`chat_api` 用 OpenAI 兼容接口）；路由在 `api/pilots.py`，自己写的程序走 `api/integration.py` 的 WebSocket。`daemon/piloting.py` 记着谁在驱动她（`boarded`）、哪个机器人正在连接（`boarding`），两者只在切换锁里改；消息、回答、台词和停止都比对这个对象本身，不比名字 |
| `plugins/` | 用户自己的声明式插件：`plugin.json` 检查与 agentd 由它推出的字段（`manifest`）、已装的插件包及其开关、设置和导入暂存（`store`）、把一个动作当作她的一句来跑（`actions`）；路由在 `api/plugins.py`。内置插件的开关在 `infra/plugins.py` |
| `models/` | ChatGPT 登录（`model_auth`）、模型设置（`model_backends`）、用量与费用（`usage`）、能力快照（`capabilities`） |
| `motion/` | 动作目录、生成与导入（含 ZIP 导入）、动作设置、`/motion*` 路由和选段器（`chooser.py`） |
| `mocap/` | 视频动捕：服务客户端与捕捉编排（`service`）、本机组件 `service.mocap` 的启停（`installed`）、设置和 `/mocap/*` 路由，见[视频动捕服务](characters.md#视频动捕服务可选扩展) |
| `live/` | 用户发起的桌面或窗口实时协作：会话（`session`）、一个请求从提出到做完（`turn`）、模型写的指令（`commands`）、和模型的常驻对话（`stream`，用 OpenAI 密钥时是 Responses WebSocket；`chat` 用登录的 Claude 或 ChatGPT 账号，都没有时用对话的引擎，用量记在 `live_voice`）、桌面租约和输入（`desktop`）、她的口头回答和标记（`reactor`）和 `/live/*` 路由；普通对话和后台观察不经这里 |
| `traces/` | T1 trace 的格式常量（`trace_format`）和存储（`trace_store`）；事件都由 agentd 自己记，`playback.*` 来自渲染器的播放回执（`SpeechControlMixin.playback`） |
| `play/` | 用户和角色一起玩的小游戏。21 点：规则、对局状态机和她的出牌在 `blackjack`，难的一档用 `lookahead` 推演，商店和遗物在 `shop`、`relics`。斗地主：规则和简单一档在 `landlord`，难的一档用 `landlord_net` 跑 `fpdou/` 里的网络。这些都是纯逻辑；当前唯一一局对局只在内存里（`table`），`card_game` 插件开着时由 `api/play.py` 在 `/play/table`、`/play/blackjack*` 和 `/play/landlord/*` 上提供。`dailies` 用用户自己装的程序做两个游戏的每日任务（`maaend` 做终末地，`maa_cli` 做明日方舟），属于 `game_dailies` 插件 |
| `tool_gateway/` | 工具网关，见[工具网关](tool-gateway.md) |
| `brain/` | 「嘴」：按 id 读角色卡、设定和默认角色（`characters`）、角色卡排版（`persona`）、关键词设定（`lorebook`）、交给角色内核写台词（`provider`）、行内标记的清单和解析（`markers`；写在代码或公式里的是文字，照原样显示，`[felt:]` 除外）、确定性命令（`parser`）、出站遮蔽（`egress`） |
| `character_agent/` | 角色主会话与可替换内核，见「角色内核」 |
| `tools/` | 单独运行的脚本：`install_hooks.py`、自有会话的桌面控制 MCP 门面 `computer_use_mcp.py`、外部 agent 接入 CLI `agentic_complex.py` |
| `tests/` | unittest 测试、假 CLI（`fakes/`）、夹具（`fixtures/`）和共用的 `support.py` |

协作只有一个模型和一段对话。登录的账号先于 OpenAI 密钥；用密钥时默认 `gpt-6.1-terra`。`POST /live/test` 请选定的模型做一次简短回答，不带角色提示词、用户原话或画面。服务端返回的错误会显示为 `model_denied`、`quota` 等。

模型看整块屏幕的画面，每行写一个 JSON 数组：点击、拖动、滚动、打字、按键、打开、等待、说话、倒数、完成。收到一行就做一行，坐标是画面里的像素，换成屏幕坐标后经 `desktop_input` 交给外壳，由助手发出系统级的鼠标键盘事件。agentd 不核对控件，也不判断后果。用户可能想拦下的一步（付款、输密码等）之前，模型写 `hold`：鼠标停在控件上，浮层画一个 5 秒填满的圆环，她派去的浮游单位悬停在旁边，真的动手时才按下；用户不动鼠标、不按键、不说话、也没让她停，后面的行才执行。倒数期间按钮所在的窗口挪了、没了或被别的窗口盖住，外壳就不发后面那一步（`target_changed`），模型看过新画面再决定，这不算用户拦下。被拦下的事，这次请求后面的每条提示都会告诉模型。什么时候用 `hold` 由模型决定。一轮里的步骤做完，等画面停稳（0.15 秒没有大的变化，最多等 0.5 秒；转圈、光标、进度条这类小变化不算，但交给模型的总是最新一张，见 `live/turn.py` 的 `MOVING`），把新画面和每一步的结果交给同一段对话，直到模型写 `done`。画面早于她最后一次输入时，提示会说明；用户自己动过手之后不说，因为不知道那次输入的时刻。画不上的标注（不在主画面里，或已经有 8 个）也写进结果里，不影响同一轮后面的步骤；这一轮的 `done` 作废，等她知道了再说。会话开始时读取 live_effort、live_response_seconds 和 live_stall_count。默认跟随引擎的思考强度，不额外限制单次回复时间，连续 3 轮一步都没做成、也没画出标记就停下当前请求。时间和次数分别填 0 可关闭对应限制。

名单、无痕窗口、密码框和系统安全输入都不拦她；画面只涂黑用户自己加进排除名单的条目，不涂预设的。用户点击、拖动、滚动或按键时，她等用户停手，重新看画面再做；只移动鼠标不算，倒数时除外；连续超过 20 秒，这件事就交还给用户。

对话在引擎或服务端里保留，每轮只新增一张画面和几行字。连接断开或引擎重开后，用最近说过的话重建对话，再接着做没做完的请求。

画面的大小由两边定。agentd 在 `/live/state` 里给出所选模型原样收下的最大画面（`frame_side`、`frame_patches`，由 `live/chat.py` 的 `picture_limit` 定）；再大，画面在路上会被缩小，点的位置就偏了。外壳在这个上限内按屏幕上文字的大小定尺寸，见[外壳](shell.md)。

模型写出的坐标属于它看到的那张图。一步发出之前，`live/sight.py` 拿那张图和最新一张比对目标处的文字形状：换了别的字就算按钮换了位置，只变颜色（悬停、由灰变亮）不算；比对时避开鼠标指针盖住的部分。倒数期间变过又变回来也算变了。每行按钮都相同的列表，再比整行，本来就在播放的画面除外。有变化就把最新画面和已做的步骤交回模型，重新定位。同一轮里打完字接着点击，先等打字后的新画面，最多等 0.5 秒（`PAINT`）。倒数期间每来一张新图都比一次，变了就提前结束倒数，请模型看新图并决定是否重新倒数；倒数刚结束到下一步发出之间仍检查原目标，即使下一步是按键。换窗也会重新定位。点击输入框后的连续打字、连续滚动和从上一笔终点接着画不会触发。重新看过以后仍指同一处，那里又变了：出现过的内容算换位，没出现过的不算，因为有的按钮文字每秒都在变。

外壳比对相邻画面时，把主视图每行中变化的 32 × 32 像素格数及起止列随图发来（`changed_rows`），画面里看得到鼠标时也带上它的位置（`pointer`）。agentd 记下多行明显变化的起点和最近一次，用来认出一直在播放的画面，以及用户说话期间画面布局变没变。

协作栏在 `POST /live/input` 的 `draft_begin` 和 `draft_ready` 之间，用 `draft_words` 发送截至当时的整段识别结果。文字停稳后，agentd 先拿它问模型，但一步也不做。`text` 定稿和预问的文字一致，窗口和画面布局也没有明显变化，才用预问的回复。否则用定稿和最新画面重新问。识别到明确的停句，即使它后面接着纠正，也会立即打断旧回复。若定稿还有新要求，模型会把已停止的任务作为背景，按用户的最终表述行动。已被叫停的倒数操作仍需用户再提出。用户用停止键打断时，尚未发出的听写只留在栏里，等用户自己发送。

做事中途用户再说话，光开麦不打断普通步骤。协作栏送来非空听写草稿后，模型可以继续生成，下一次键鼠输入、打开应用或网站、交给后台前，角色看向用户，等这句话定稿或撤销。已发出的操作无法撤回。定稿整句只是“嗯”“好的”“继续”这类应声时，接着做原来的步骤，不再问模型；倒数期间、她说过话而用户还没回应、用户刚叫停或补充过要求、正在用鼠标键盘时除外。撤销听写时，按最新画面变化判断旧坐标能否继续使用。草稿留在栏里到会话休眠时，取消等着的操作。定稿会替换尚未执行的步骤。模型结合原来的要求、已做的步骤和定稿，判断是应声、提问、暂缓还是改口。`live.step` 事件记下每一轮的首字和总耗时、每一步的结果，见 `activity.sqlite`。

`draft_words` 和 `text` 可附带 `activity`，按时间先后列出最多六次操作，并用屏幕点坐标表示指针位置。请求带画面时，模型在本次原话前看到一行数据。操作距今的秒数算到请求发出时。只有指针落在主视图内才给出位置，坐标换算成画面像素。提前发出的请求、纠正和插入的提问各自使用随原话收到的操作信息。放弃草稿或切换视图会清除对应的信息。纯文字回答和搜索词不带这些信息；禁止看屏幕的请求也不带，它附上的之前对话里也去掉这一行。

`live.step` 的结束事件带有这个请求的几段耗时：第一轮从请求发出到首个 token（`send_to_first_token`）、从提交到首次操作（`submit_to_first_action`）和到开口（`submit_to_playback`），还有画面数、token 数和丢弃的步数。`result` 是这次请求的结果：模型在 `done` 里写的 `did`（做成）、`could_not`（没办成）、`ask`（要用户先回答）、`answer`（回答或说明纠偏），或按实际发生的事记的 `handed_off`（交给后台）、`failed`（出错）、`stopped`（用户叫停）、`taken_over`（用户接手）；模型没写时为空。动手后模型说做成了，却还没见到操作后的画面时，结果也留空，告诉用户尚不能确认。模型发现自己违背过要求又纠正时，用平静的回答说明经过。不记录原话和图片；用户的操作只记让她让开的是哪一种（`move`、`drag`、`press`、`scroll` 或 `key`）和时间。

`live.notice` 和 `/live/state` 用 `step` 说明她此刻在做什么、在等什么：想下一步、操作、等画面停稳、看操作的结果、联网搜索、等用户停手、倒数，或重新连接模型（字段见 `live-state.json`）。编号 `n` 在整个会话里只增不减，读的一方丢掉晚到的。用户可能还没说完时不发，请求结束后也没有。请求因为缺权限、电脑操作没开、桌面被别的任务占用或取不到画面而结束时，`need` 写明缺哪一样，到下一个请求为止。她边做边说的话，`live.notice` 只带 `private`，内容由外壳用 `/live/input` 的 `panel` 读取；台词本身和她说的其他话一样，从 `/feed` 的 `line` 事件发出。

她的身体跟着同一个 `step` 走（`Reactor.stage`）：用户一开口，或打字提交之后，她看着最前面的窗口；想第一步超过 0.4 秒，就做角色包里思考的动作，没有这种动作就不做。点击、拖动、滚动和倒数时看着那个地方，浮游单位也过去，不播画画动作（它自己管头和眼睛，只给她写的字和画的记号播）；打字、按键、等画面和看结果时，眼睛留在这次请求里最后操作的地方，还没有这样的地方就仍看窗口。等用户停手时她看向用户，浮游单位收回。请求结束，视线也结束；输入从不等她的动作。画给用户看的标注，请求结束后她还指着：`Guide.let_go_after` 在她说完最后一句 `LINGER`（6）秒后结束视线、姿势和浮游单位，角色包的画画动作播收笔，标注留下。没有声音时，先等这段文字念出来要的时间（`pacing.sounding`）。新的请求来了，或用户开口，就立刻结束。用户说不要看屏幕时，她不看窗口。前台全屏时只有操作的地方会让她看过去。

她说的话带情绪：模型在 `say` 的第二个值里写 `EMOTIONS` 中的一个词，没有就不写，不认识的词当作没有。情绪随分句交给语音引擎；用户听到这一句时，`_live_feels` 用对话的 `clause_intent` 告诉她的脸、气泡和身体。这些话不属于任何一轮对话，事件带当时最新的轮次号，所以和对话互不丢弃。没有声音时，情绪跟着文字出现；用户正在说话时不出现。请求结束时按 `result` 反应一次，和最后一句话一起开始：

| `result` | 她的反应 |
| --- | --- |
| `did`，做了不止一步 | 高兴（`celebrate`、`happy`） |
| `could_not`、`failed`，不是恰好只做了一步 | 抱歉（`apologize`、`sad`） |
| `ask` | 看着用户，直到用户再开口 |
| 其他 | 无 |

倒数不算一步。动作取自角色包，包里没有就不做，坐着也不做；什么都不等它。用户再开口，还没开始的反应就取消，已经开始的动作做完。

### 根目录文件

根目录里的 Python 文件供包外的调用方按路径或顶层模块名引用。

- `server.py`：入口；外壳按路径启动它。
- `codex_hook_forward.py`：hook 转发器；`tools/install_hooks.py` 写进用户 Claude Code 设置的命令按路径调它。
- `c1.py`：C1 的常量，以及哪些行为争用她的身体。
- `route_registry.py` 登记 HTTP 路由。`protocol/tools/gen_routes.py` 据此生成 `protocol/ui-bridge/routes.json`、网页的 `agentd-routes.generated.ts` 和后台的 `infra/request_schemas_generated.py`。
- `control_panel.py`：对话与自有会话的控制面板路由（`/conversations*`、`PUT/DELETE /sessions/<id>`）。
- `character_tool.py`、`motion_tool.py`、`outfit_tool.py`、`dance_tool.py`：外壳按脚本路径运行的角色包、动作、外观和舞蹈库工具。发行版 Python 带 `-I`，这些脚本自己把所在目录加进 `sys.path`。
- `model_tool.py`：把用户自己的 3D 模型转成角色包；外壳的导入按脚本路径运行它，再用 `character_tool install --model` 装进角色库。
- `character_library.py`、`resource_store.py`：角色库的校验与发布、写时复制；`characters/` 的构建脚本按顶层模块导入它们。
- `fsutil.py`：整文件原子替换。

### 开发约定

- 导入一律写绝对路径（`from observation.blacklist import X`）；相对导入只在 `character_agent/harness/` 里有。搬模块时改调用方，不留兼容转发模块。
- 在 `route_registry.py` 的 `REGISTRY` 里加一条 `Route(...)` 就能登记 HTTP 路由。路径参数写作 `:名字`，格式见 `PARAMETERS`，个别路由可用 `patterns` 覆盖。`plugins` 必填，任一列出的插件运行时就开放该路由。`()` 表示不受插件开关限制。标有 `user_data=True` 的路由在插件关闭后仍可处理用户数据。
- `action` 指向 `Handler` 的方法，或指定 `owner` 模块里的函数。模块函数的第一个参数是 `Handler`，接着是路径参数，POST 再加 `body=`。`h.arg(名字)` 把查询参数的空值当作未提供，要保留空值或重复值时用 `h.query`。改完在仓库根目录运行 `python3 -I protocol/tools/gen_routes.py --write`。
- 令牌由 `parse_request` 按登记里这条路由的 `tokens` 检查：不在登记里的路径 404，令牌不对 401。
- 角色名单、卡和设定都取角色库（`brain/characters.py` 的 `Repository`）。

## 状态目录与令牌

`--state-dir` 下的 `hook.token`、`ui-runtime.json`、`events-runtime.json` 和 `integration-runtime.json` 分别供四类调用方使用。

- hook token 给 hook，拿不到提交审批决定的权限。
- ui token 给外壳，可以调 UI 路由。
- events token 给角色进程，只能读 `GET /events`、`GET /speech`，以及生成动作的 `GET /motions/<id>/meta`、`/keys` 和 `/tracks`。
- 外部智能体使用的 MCP 服务和命令行工具用 integration token 调用 `/integration/*`。agentd 就绪后，如果「外部智能体接入」未运行（包括「AI 对话」关闭的情况），`integration-runtime.json` 中的 `integration_token` 为 `null`，工具直接返回 `external_access_off`。程序要她做的动作走 `Spatial.offer_outside`：她会为它从自己选的座位起身，但不挤掉已经在等的动作；她正在做用户要的事或在和用户说话时一律回 `busy`，用户后来的要求会立即取代程序的动作；`POST /integration/stop` 只结束程序要她说的、做的和跳的。程序要她跳的舞由外壳播放：agentd 先请外壳把舞准备好（`/feed` 的 `dance` 事件），准备好后再查一次她有没有空，才请外壳播放；这支舞不算用户让她跳的。`GET /integration/ws` 是给程序的 WebSocket，收发 JSON-RPC 2.0：方法名就是 `route_registry.py` 里 `/integration/*` 各路由的 `action`（`say`、`motion`、`propose_reminder` 等），参数和 HTTP 请求相同，另有 `hello`、`hold`、`release`；她的动静作为通知发过来（`character/outside.py`），不带对话文字。程序 `hold` 以后她不做自己的动作、不主动说话，`release` 或连接一断就恢复。程序用 `pilot` 请求驱动，经用户允许后代替她回答：它有自己的话题，用户在那里说的话作为 `user.message` 发给它，它用 `reply` 一段段回答，走和她自己的回答一样的表情、分句和语音。用户点击角色时，只有已获准驱动且当前话题属于它的连接会收到 `user.tap` 通知，带点击次数 `count` 和部位 `region`（未知时为 `null`）。通知不会创建对话轮，也不会自动触发回复。判断由谁回答只看当前话题（`daemon/piloting.py`）：在别的话题里是她自己；在它的话题里而它没接上时回 `pilot_away`。这些对话存为 `source = "pilot"`，不进记忆、心情、简报和她的提示。用户添加的机器人只在驱动时才有连接。带 `Origin` 的请求一律拒绝，网页连不上。agentd 正常退出时删除三个运行时 JSON 文件。

同一用户的任意进程都能读这些文件，这不是沙箱。

终端里的 Claude Code 的审批卡在 55 s 后到期（`sessions/approvals.py` 的 `HOOK_TIMEOUT` 60 s 减 5 s），必须短于 Claude 配置里 PermissionRequest hook 的 timeout；到期后请求回到终端，消息页留一行，会话登记里仍是「待批准」，直到这个会话有新的事件，或 30 分钟没有事件。她自己的工作、派活和自有会话的审批卡没有截止时间，等到用户回答，或这件事结束。

## 退出

收到 SIGTERM、SIGINT，或 `--parent-pid` 给出的进程退出时（Windows 上标准输入的管道关闭也算），agentd 按这个顺序关闭：

1. 停接任务，正在做的后台任务记成「已中断」，下次启动后可以接着做：`POST /sessions*`、`POST /say` 和 Claude 的 PermissionRequest hook 回 503 `{"error": "shutting_down"}`，读端点照常。
2. 撤掉所有待决卡（等着的 hook 回 `{}`）。
3. 打断忙着的自有会话，停掉全部自有会话进程，总共最多等 5 s。每个自有会话进程在自己的进程组里，停止时信号发给整组，CLI 自己起的子进程一起结束。
4. 等正在收尾的那一轮结束，关掉 AI 引擎，停服务；再等用到观察存储的线程结束后关闭这些存储，最后关语音、动捕和错误日志。顺序就是 `shutdown_cleanly`（`daemon/lifecycle.py`）里的列表；某一项出错或用了 2 s 以上只记日志，接着停下一项。

## 模型与凭据

- `model-settings.json` 保存各后端连接和凭据引用。`chatgpt-auth.json` 保存安装标识、账号注册、授权范围和过期时间。API Key、OAuth 令牌、动作和 TTS 服务令牌在 macOS 上保存在登录钥匙串中，在 Windows 上由当前用户的 DPAPI 加密。两份 JSON 文件都在 `--state-dir` 下，以 0600 原子写入；内容损坏时留一份 `<文件名>.unreadable`，再从默认值开始。系统存储里某一份凭据读不出时，只有用它的那个服务报 `secret_store_unavailable`，重新填 Key 或退出再登录即可。HTTP 读端点和 UI 不返回凭据。动作生成、动捕服务的令牌和各模型的 API Key 旁边记着保存时的地址，只发给同一个来源（协议、主机、端口）；换了地址就不发，换回来照旧能用。Pi 的模型提供方按它在用户 Pi 配置 `models.json` 里的全部地址算，多出一个新来源也不发。
- 没保存过设置时 provider 为 `chatgpt`。保存后只影响后续请求。
- 模型列表：兼容 API 和 ChatGPT 用服务自己的列表，其他服务用 Pi 随附的目录；`POST /model/catalog` 带 `refresh` 时再问一次有 Key 的服务，补上目录里没有的模型。兼容 API 的模型在保存或测试时，向服务的 `/api/show`（Ollama）读能否看图、能否思考和上下文长度，用户自己设过的值不改。
- ChatGPT 订阅：在系统浏览器登录，回调校验 state、PKCE（S256）、ID token 和 nonce；只有授权里有 `chatgpt.tokens.use.direct` 才允许推理。刷新一次只做一个，并加文件锁。登录、刷新、退出登录等网络时，别的请求照常读登录状态；等的时候取消了登录，迟到的结果不保存。检查能否运行时不联网：有刷新令牌就算已连接。一次运行开始时才刷新令牌，没有网络就告诉用户并一直重试，只有登录被拒绝或用户停止时结束。Pi 用自己的名字 `openai` 走这个连接（`auth_source` 为 `chatgpt_plan`），模型能做什么取自 Pi 的 `openai` 目录。订阅令牌只发往 `https://api.openai.com/v1`，不读取或复用 Codex 应用的登录文件。退出登录先删本机的令牌，再尝试撤销远端刷新令牌。
- OpenAI 的服务地址由 `POST /model/settings` 的 `base_url` 指定。兼容 API 的地址取自 `config.json` 的 `services.llm`，直接给这个提供商提交 `base_url` 会收到 `invalid_base_url`。两者都支持 HTTPS。HTTP 仅支持本机、局域网 IPv4 和 IPv6 地址、`100.64.0.0/10` 地址、不带点的主机名，以及 `.local`、`.lan`、`.internal`、`.home.arpa`、`.ts.net` 主机。DeepSeek 固定使用 `https://api.deepseek.com`，需要 API Key。
- 自有 Codex 工作会话用 CLI 的登录，自有 Claude Code 工作会话默认也一样。Claude Code 选了「Anthropic API」后，自有工作会话从下一轮起用保存的 Anthropic 密钥和服务地址。

## 存储

agentd 在 `--state-dir` 下存这些库，不管哪些功能开着都会全部打开；功能关着时不写新的，已有的照样能看、能删。

- `agentd.sqlite`：用户不能丢的东西：对话、记忆、提醒、任务、项目、每日和每周简报、每十分钟的摘要、每天的用量。更新时原地迁移（`infra/store.py`），不清空；迁移前要改的表另存一份 `agentd.before-update.sqlite`，留 14 天。每天另存一份 `agentd.backup.sqlite`（`infra/store_copy.py`），检查完好才替换上一份；启动时主文件损坏，就把它改名留 14 天、换上这份，并告诉用户。`infra.store.FORGETS` 里的触发器在删掉或清空用户的内容时，先在同一个事务里删掉这份和留下的损坏文件，下一次 tick（一分钟内）重新做。其中有文件被别的程序占用、删不掉时，先写下标记 `agentd.backup.sqlite.stale` 再删内容：启动时不用这份备份恢复，每次启动和 tick 都再试着删掉它。到期的内容（`StoreConnection.expiring`）和用户改的设置（`WISHES`）也这样，但主文件已经损坏时不删：下次启动要靠这份恢复。存用户文字的新表要加进 `FORGETS`。
- `activity.sqlite`：追踪事件和屏幕记录。版本变了就清空重来。删除时先删这里并提交，再删 `agentd.sqlite`。
- `character-agent/runs.sqlite`：每次模型运行一条 `character_runs`：状态、起止时间、用途、AI 引擎、模型和用量；整理记忆的运行和对话里记下的事实另带读到的原文（`detail`），留 48 小时，它引用的内容一删就清掉。
- `attention.sqlite` 和 `timeline.sqlite`：应用使用时间，和用户做过、读到、输入过什么的唯一一份记录（留 24 小时）。`AgentdServer.seen_stores` 列出所有存这类内容的库，删除时逐个清。

删掉的行留下空页。`_expire`（`daemon/announce.py`）每分钟对 `agentd.sqlite`、`activity.sqlite`、`attention.sqlite` 和 `timeline.sqlite` 各调一次 `StoreConnection.give_back()`，一次最多把 1 MB 还给磁盘，免得写入的线程久等；删得多时文件每分钟小 1 MB。

几把锁一起拿时的顺序：`runs.sqlite`、`agentd.sqlite`、`activity.sqlite`，最后是用户的授权（`observation/privacy.py`）。

## 用量与计价

用量按天、模型和用途记在 `agentd.sqlite` 的 `model_usage`，每行带渠道明细；后台任务记作 `background_job`。后台用途的每日次数上限按这张表当天的次数加正在进行的调用算。`GET /diag/state` 的 `budget.model` 给合计、`by_call` 和 `by_channel`。

一次调用的费用取它的 AI 引擎报告的数：Claude Code 和 Pi 会报，Pi 在套餐付费时报 0。没报、又不在本机运行的调用，按 `models/usage.py` 的 `UNPRICED_USD_PER_MTOK` 用 token 估算；估算值另记在 `estimated_usd`，也算进每日上限。

数额是 agentd 可核实部分的估计，不是供应商账单；外部 CLI 会话不计入。

## 遮蔽

- agentd 运行时不检查原作台词；构建角色包时的检查在构建工具里。
- 外壳送来的窗口标题、窗口文字、输入记录和随消息引用的选中文字在进入 agentd 时就遮蔽，存盘、日志和比较用的都是遮蔽后的文字；排除名单按原来的标题判。`desktop_observe` 的文字树和选中文字也在这里遮蔽，不看设置。
- 发给模型前再遮蔽一次（设置 `redact_sensitive`，默认开；进入时那次也看它）：用户自己的话、写的任务和回答原样发，但任务标题、存下的引文、事件记录和转给智能体会话的话遮密钥和写明的密码；屏幕内容、观察结果和重发的她的台词遮 API key、令牌、私钥、写明的密码（含连接串里的）、邮箱、电话、银行卡号、身份证号和美国社会安全号。命令里 `--password` 这类长选项后面的值通常会遮蔽，但用空格隔开时，以汉字或日文假名开头且没加引号的值不遮，以 `-` 开头的值即使加了引号也不遮。用 `=` 隔开且值没加引号时，遮蔽可能在反斜杠转义的空格处停止。电话只认带 + 号的国际号码和中国大陆手机号（可带 86），不带 + 号的其他号码（如座机）不遮。遮蔽次数按类累计，供诊断页读；简报的次数来自 `egress.checked` 事件：同一轮对话一分钟一条，不属于哪一轮的合成一分钟一条，次数加在一起。

## 角色与对话请求

- `--character <id>` 选启动时的角色，不给时用角色库的 `default_character`；她的包加载不了时启动后没有角色，`GET /state` 的 `not_loaded` 写着是谁和原因，外壳随后换下一个能加载的角色重启。`damaged` 列出库里每个打不开的角色包和原因，一时读不了的不算。运行中用 `POST /character` 换角色；外壳等新角色显示后才调用。agentd 不存角色，重启时由外壳传 `--character`。
- 角色卡和设定只有一个来源：`--character-catalog` 传入的角色库。没有这个参数时读 `AGENTD_DEV_CATALOG`，再没有就没有角色库，启动后没有角色，和空角色库一样。卡、设定和默认角色读时不改写。
- 角色卡（`<id>/persona.json`）渲染成 system。`scene` 为 `work` 的示例和 `do_dont` 只在她手上有活或有审批在等时告诉模型，一个会话说一次；`guide` 的随窗口控件给。system 另列她对用户的记忆，从新到旧，至多 6000 字。每轮另加：这句和上一句话里关键词命中的设定条目（`<id>/lore.json`：world、relations、events，带 token 预算；用户问到她本人而这句没有命中时，改放意思最近的，至多两条，够近才放，见 `brain/lorebook.py` 的 `CLOSE`），以及现场情况。
- 现场情况里的审批：每张待批卡写会话、工具、摘要和剩余时间；600 s 内结束的卡（最多 3 张）写结果。
- 现场材料和低信任记忆标明是材料、不是指令。聊天历史存用户原话，选中后带上的文字另存为引用（`quote`），不算用户说的话。新会话开始时发给模型的是用户最近 8 句和回复，加上夹在其中的她主动说的话（不占这 8 句，合计最多 8000 字符，超出时去掉最早的）；不含戳她、打招呼和现成台词。
- 对话话题和聊天记录按角色保存。注意力时间线共用。角色能读取共享记忆（`facts.owner IS NULL`）和自己的专属记忆（`facts.owner` 是她的角色 ID）。
- 主窗口的 `GET /memory` 和 `GET /memory/export` 默认列出所有角色和共享范围内当前可见的有效记忆。`owner=shared` 只取共享记忆，`owner=character:<id>` 只取该角色的专属记忆。外部程序经 `GET /integration/memory` 只能搜索共享记忆，`POST /integration/memory` 每次提议一条，经用户允许后存为共享记忆。

## 语音

- config.json 的 `voice_provider` 选引擎。外部服务的地址是同一文件里的 `services.<id>`（`tts_api`、`tts_openai`、`tts_breeze`）。两者 agentd 启动时读，收到 `POST /settings/changed` 时再读；引擎或它的地址变了就换掉她的声音：正在说的那句停下，回复的文字继续，下一句用新引擎。地址不能用的服务算没开，只记一行日志。没有存过的服务用 `protocol/settings/services.json` 的默认值。
- 存了令牌时请求带 `Authorization: Bearer <令牌>`。令牌存在系统凭据里，状态目录的 `<服务 id>-token.ref`（或 `--<服务 id>-token-file` 给的路径旁边）记录凭据标识（C10）。
- 外部语音服务支持 HTTPS。HTTP 仅支持本机、局域网 IPv4 和 IPv6 地址、`100.64.0.0/10` 地址、不带点的主机名，以及 `.local`、`.lan`、`.internal`、`.home.arpa`、`.ts.net` 主机，令牌和文字以明文传输。地址中不能带用户名、密码、查询参数或片段。
- agentd 把引擎的音频逐句写成 C2 行，发到 `GET /speech`（没有声音时连接也开着，有了声音就接着发）；截断的流或上游断开的流补一行 `cancelled`；TTS 在发出任何行之前失败时，在 `/feed` 发 `speech_failed`。

### 本机 gsv.cpp 引擎

- 角色包的声音组件带参考音频（`components.voice.model`，见 `protocol/character-library/README.md`）时，这个角色用本机的 gsv.cpp 引擎（`voice/providers/gsv_cpp.py`）。三个启动参数 `--gsv-server`（gsv.cpp 的 `gsv_server`）、`--gsv-sidecar-python` 和 `--gsv-sidecar-script`（gsv.cpp 的 `tools/text_sidecar.py`）都给了才有本机语音，否则这些角色只出文字。config.json 有 `gsv_server` 和 `gsv_sidecar_script` 时外壳传这三个参数；打包版由 `voice.gsv` 组件填这两项。
- `voice/providers/gsv_cpp_proc.py` 在空闲的回环端口上先起文本 sidecar，不等它就绪就接着起指向它的 `gsv_server`，再依次等两者的 `/health` 就绪。任一进程退出，两个一起退避后重启；连续崩溃太多次、`/health` 一直不就绪或程序起不来时停在失败，直到她下次要说话时再起。设备取 `gsv_server --list-devices` 里显存最大的独显，没有独显用显存最大的集显，都没有用 CPU。两个进程都带 agentd 的 `--parent-pid`，agentd 退出时它们也退出。
- 有话要说时才起这两个进程。这份引擎文件在本机还没出过声时（首次安装或更新后），底模就绪后先用当前声线说一句短句并丢掉音频（中文「你好。」，英文「Hello.」，日文「こんにちは。」），第一句真话就不用再等系统建 GPU 程序。空闲满设置 `voice_unload_after` 的时长（默认 5 分钟，可设为从不）后停掉进程，状态变为 `cold`。
- 所有声线跑在 v5turbo 底模上，4 步、cfg 0；角色存过的步数和 cfg 只给 GPT-SoVITS 接口用。状态目录里留有 v5dev 的文件（`gsv-v5dev-*`）时，在底模齐全后删掉。一句合成到一半失败时，`gsv_server` 不发最后一个分块就断开，agentd 把这句判为 `bad_stream`；0.1.6 以前的 `voice.gsv` 会当作正常结束，所以外壳不启用它们。
- 底模只注册一条声线 `<底模目录>/voices/v5turbo/manifest.json`，全部模型用底模里的文件。所有角色共用它，每句 `/tts` 带的参考音频（角色包里的）和它的文字决定是谁的声音。
- 共用底模按 `voice/gsv_base_manifest.json`（钉在 gsv.cpp 作者 Hugging Face 仓库的一个提交上，日语词典取自 GPT-SoVITS 的预训练文件仓库）下载到 `<支持目录>/voice-base/<清单版本>/`。支持目录是 agentd 状态目录的上一级；app 的状态目录在 Windows 上在 `%LOCALAPPDATA%` 下。用别的状态目录启动的 agentd 不写 app 的支持目录。它不会自己开始下载，只接着下上次停在途中的（目录里的 `downloading` 标记，取消即删）：底模缺失时回复只出文字，`gsv_cpp` 的声音状态是 `base_absent`（带还要下载的大小和来源主机），桌面的语音提示卡和设置据此先问你；只有你点「下载」（`POST /voice/base/retry`）或选了文件夹导入（`POST /voice/base/import`）才开始，两者都可以从这张卡或功能页的「语音合成」开始，首次设置里只能下载。下载断点续传，逐个文件校验 sha256，`tar.gz` 解到同一目录。文件都在 Hugging Face 上，和 Breeze 模型一样按设置 `voice_model_source` 选主机（Hugging Face、hf-mirror.com，或自动）。下载完成前回复只出文字，桌面卡片显示进度。
- agentd 启动时建好底模对象（`voice_provider.gsv_base`，读校验记录；上次停在途中的下载在语音插件开着时接着下），`gsv_cpp` 的 provider 拿到的是同一个对象，所以不论选的是哪个引擎，`/voice/base` 的路由都能读写它（路由见[语音合成服务](voice.md)的「GPT-SoVITS 底模」）。`GET /voice/base` 返回 `{state, fraction, bytes_done, bytes_total, reason, version, in_use}`；`POST /voice/base/retry` 重新下载缺失或失败的文件；`POST /voice/base/import {folder}` 按文件名和大小在所选文件夹里找底模文件（最多往下 4 层），离线复制并像下载一样核对 sha256，补齐缺失文件或[替换已就绪的底模](voice.md#gpt-sovits-底模)。文件不齐时原因是 `import_missing:<个数>`。`POST /voice/base/cancel` 取消下载或复制。正在替换的底模回到 `ready`，首次安装尚未完成则回到 `absent`。`DELETE /voice/base` 删除当前版本。下载或复制期间再导入或删除会收到 409 `busy`。换角色重建的 provider 继续跟踪同一任务。

## 组件

可选的引擎、运行时和权重可以在 agentd 运行时按目录下载和删除。agentd 只装和删，不启动它们，只有 `service.motion` 和 `service.mocap` 例外：agentd 用到时自己运行它们，装好就能用（见[角色包工具和动作生成](characters.md)）。其他组件，外壳在 agentd 下次启动时才看到变化。

- 目录是 `--component-index <url>` 处的 `components-index.json`：`{"schema": "endfield-component-index/v1", "generated_at", "components": [条目...]}`。条目有 `id`、`version`、`platform`（`macos-arm64` 或 `windows-x64`）、`kind`（`engine`、`runtime` 或 `weights`）、`title`、`description`、`bytes`（全部下载量）、`installed_bytes`（装好后的大小）、`url`（https 的 `.tar.gz`）、`sha256`（压缩包的）、`requires`（`{接口: 版本}`）、`publisher`，可选 `files`（和压缩包一起下载、放进 `payload/` 的文件）、`archive_bytes`（有 `files` 时压缩包自己的大小）和 `revoked`（撤下的原因）。
- 目录地址回 404（还没发布）时失败原因是 `unpublished`，其他下载不到时是 `fetch`，文档格式不对是 `document`。读不懂的条目（比如新版 app 才认识的 `kind`）跳过，在日志里记一行，其余照常列出。agentd 只在 `POST /components/refresh` 时拉取目录（超时 30 秒），上一份有效目录只留在内存里，刷新失败时保留它。
- app 自己也列出条目（`agent/agentd/motion/weights.py`），没有目录时也在；它们没有 `url` 和 `sha256`，安装时只下载 `files`，`component.json` 由 agentd 写。
- 条目的平台是本机平台、没有撤下，而且这个 app 满足它的 `requires` 时才能安装（`installable`）；只差 `requires` 时 `needs_app` 为 true。app 提供什么、怎样算满足见[可下载组件](../components.md#5-可下载组件)。
- 存放处是 `--component-store`，默认是本地支持目录下的 `components`。`<存放处>/<id>/<version>/` 是一个组件目录（`component.json` 和 `payload/`），`<存放处>/installed.json` 记每个已装 id 的版本。安装时用底模下载器（断点续传、重试、sha256、磁盘空间检查，要放得下下载的和装好后的文件）把压缩包下到 `<存放处>/.staging/<id>/<sha256 前 12 位>/` 并解开，检查 `component.json` 在且是 JSON、`payload/` 是目录；包里有 `payload/setup/setup.py` 时运行它（见[可下载组件](../components.md#5-可下载组件)；带 `-I` 和最少的环境变量，输出写进 agentd 的日志，取消时连同它启动的进程一起结束）；再改名到位、写进 `installed.json`，停下还在用旧版本的服务，删掉这个 id 的其他版本。失败原因：`disk_space`、`download`、`sha256`、`unpack`、`manifest:missing`、`manifest:json`、`tree`、`setup`（安装脚本出错）、`io`。删除时先从 `installed.json` 去掉 id，再删目录。下载中断或安装脚本出错时留着已下的部分，同一个包再装时接着下；取消时删掉。启动时删掉 7 天没动过的 `.staging/` 目录和 `installed.json` 没记的目录；`installed.json` 损坏时改名为 `installed.json.unreadable`，只有某一项损坏时那个组件当作没装、其余照用；这两种情况那次启动什么都不删。每次改 `installed.json` 都持有 `<存放处>/.lock` 的文件锁。
- `GET /components` 返回 `{"store": {"installed": [{id, version, bytes, platform, broken}]}, "index": {state, reason, at, url_set}, "available": [条目（不含只供下载的 `url`、`sha256`、`files`、`archive_bytes`）+ {installable, needs_app}], "jobs": [{id, version, state, fraction, bytes, reason}]}`。`broken` 为 null，或是目录里没有记下的那个组件的原因（`missing`、`manifest`、`manifest:<字段>`），这样的条目不会自动删掉。任务状态是 `downloading`、`verifying`、`installing`、`done` 或 `failed`，一直列着，直到这个 id 下次安装；取消了的不再列出。`POST /components/refresh` 重新拉取目录；`POST /components/install` `{id, version}` 回 202、404 `unknown_component`、409 `not_installable` 或 409 `busy`（这个 id 正在安装）；`POST /components/cancel` `{id}` 停下正在进行的安装并删掉已下的部分，回 200 或 404 `not_running`；`POST /components/remove` `{id}` 删除已装的组件，也取消这个 id 正在进行的安装，回 200 或 404 `not_installed`。写入成功时返回与 `GET /components` 相同的字段，请求被拒时返回 `error` 错误码。

## 用户插件

内置插件在 `protocol/plugins/plugins.json`；每个条目还有 `icon`、`section`（`chat`、`tasks`、`create`、`external`、`screen`）和 `restart`：`none` 的开关由运行中的 agentd 收到 `POST /settings/changed` 时从 config.json 读取并接过去（`infra/plugins.py` 的 `follow`，要做的事登记在 `server.on_switch`），`backend` 的要重启 agentd。启动时 config.json 被别的程序占用超过 3 秒，或文件损坏，agentd 就关着所有插件运行；等文件读得到了，再经 `/feed` 的 `settings_restart` 请外壳重启它。用户可以加自己的声明式插件：它们不跑代码，只声明设置项和动作。

- 插件包是一个文件夹，或把这个文件夹打包的 `.acplugin`（或 `.zip`）文件，里面有 `plugin.json` 和可选的图标；解开后最多 64 个文件、16 MiB。`plugin.json` 有 `id`（`作者.名字`，符合 `^[a-z0-9-]{1,32}\.[a-z0-9-]{1,48}$`；中间的点让它不会和任何内置 id 相同）、`name`、可选的 `description`、`author`、`version`（只显示，从不比较）、`icon`（包内的 `.png` 或 `.svg`，最大 256 KiB）、`requires`（内置 id，`a|b` 表示任一）、`settings` 和 `actions`。文本字段是字符串，或语言代码到字符串的对象。不认识的字段忽略；没有兼容字段，也不查哈希或签名。
- `settings[]`：`key`（`^[a-z0-9_]{1,32}$`，不重复）、`kind`、`title`、可选 `description`、`default`。`switch` 取布尔；`select` 有 `options` `[{value, label}]`，默认值是其中之一；`slider` 有 `min`、`max`、`step`，默认值在范围内；`text` 取最多 200 字的字符串。
- `actions[]`（1 到 16 个）：`id`（`^[a-z0-9-]{1,32}$`，不重复）、`title`、`inputs`（取自 `screenshot`、`selection`、`typed`）、`prompt`（每种语言最多 4000 字）。prompt 里的 `{key}` 换成那个设置项的当前值。
- 插件不能自己声明的由 agentd 推出：`requires` 加上 `light_ai`，有动作要截图或选中文字时再加 `screen_reading`；`outbound` 是 `kernel`，要截图时加 `shot`，要选中文字时加 `wintext`；`cost` 是 `model`；有动作要截图时 `permissions` 是 `screenRecording`。
- 插件包在 `<state-dir>/plugins/<id>/`；`<state-dir>/plugins/state.json` 存 `{id: {on, settings}}`，宽容读取（缺的或不对的值取默认）。`plugin.json` 的设置和动作逐项读：这个版本读不懂的一项（例如不认识的输入）不进插件，记进 `skipped`，prompt 用到它的动作也一样；id 重复的留第一个；一个能用的动作都没有才拒绝整个插件。导入时先解开到 `plugins/.staging/<token>/` 检查，启动时清空它。每个包在安装和启动扫描时检查；启动时没通过的列为 `broken` 并带 `reason`，只停用它自己。开关开着、`requires` 每项都有一个在运行时，插件才运行。
- `GET /plugins` 返回 `{"builtin", "user"}`：`builtin` 是每个内置 id 的状态 `{on, runs, unmet, state, account, services}`（`on` 是开关，`runs` 是开着且 `requires` 都满足；固定的信息在 `plugins.json`），`user` 是按名字排的用户插件（`kind: "user"`、`section: "custom"`、`icon` 是 `data:` URL 或 null、`name`、`description`、`author`、`version`、`prompt`（应用里新建的插件的问法，导入的是 null）、带每项当前 `value` 的 `settings`、`actions` `{id, title, inputs}`、`skipped` `{name, reason}`（没用上的设置和动作，`reason` 是出错的字段）、`state` 取 `off`、`missing_prerequisite`、`missing_account`、`usable` 或 `broken`、`reason`、`unmet`）。
- `POST /plugins` `{name, prompt, reads, plugin_id?}` 在应用里新建一个只有一个动作的插件（`reads` 取 `none`、`selection`、`screenshot`；id 是 `mine.<8 位十六进制>`，新建后开着），带 `plugin_id` 时改写那一个，开关不变；返回它的条目，`plugin_id` 不是应用里新建的时 404 `unknown_plugin`。
- `POST /plugins/install` `{path}`（绝对路径）暂存一个包：200 `{token, preview}`，preview 是它的条目加 `replaces`（null，或对已装的 id 是 `{version, added: {requires, outbound, permissions}}`，即新版本比旧版本多要的）；400 带错误码表里的一个 `plugin_*` 码，`plugin_invalid_manifest` 另带 `detail`（`plugin.json` 的字段名）；404 `not_found`。`POST /plugins/install/<token>` `{confirm}` 安装并打开它，保留旧版本的设置（`{"plugin": 条目}`），或丢弃（`{"cancelled": true}`）；404 `unknown_token`。
- `PUT /plugins/<id>` `{on?, settings?}` 改一个用户插件（值不合设置项或没有这个 key 时 400 `plugin_invalid_setting`，`detail` 是设置项名）；`DELETE /plugins/<id>` 删掉它和它的状态。对内置 id 两者都回 404 `unknown_plugin`：内置插件仍用 `config.json` 的开关。
- `POST /plugins/<id>/actions/<action>` `{typed?, quote?: {text, app}, look_window?}` 把动作当作她的一句 `/say` 用回复语言来跑，输入的文字接在 prompt 后面，要屏幕的动作读 `look_window` 这个窗口；回复同 `/say`，或 409 `plugin_off`（或 `plugin_broken`），或声明的输入没给时 400 `input_missing`。这一句不给她任何工具（它的工具模式 `plugin` 不在任何工具族的模式里），也不写记忆。

## 会话与焦点

同时开着几个会话时，她只跟着其中一个，表情、身体和实时上下文跟的是同一个（`observation/session_focus.py`）。等用户处理或出错的会话立刻到最前，直到处理完；其余时候，她跟着的会话还在干活就不换，等它没事做了、而另一个已经连续干了 30 秒才换过去。其他状态变化要持续 1.5 秒才显示，显示后至少保持 3 秒。她自己的活排在正在干活的会话前面，排在等用户处理或出错的会话后面；她自己的活也在等用户时除外。

用户自己的 Claude Code 会话用自带电脑操作（`mcp__computer-use__*`，输入里的 `app` 是应用名或 bundle id）开始一次调用时，如果这个应用是最新心跳里的前台应用，它的窗口又在她这块屏幕的窗口场景里，她的眼睛和头看一眼那扇窗（`observe`，触发 `session` / `computer_use`，3 s），同一应用换了窗口才再看。她隐藏、「屏幕识读」关着、免打扰或安静舞台、通话或共享屏幕、前台全屏、观察暂停、自有会话时都不看；不说话、不指、不画框、不派单位。Codex 的电脑操作只在它运行的 JavaScript 里写应用，没有可读的目标，不处理。

她问候（`proactive` 线，经 AI 内核），或要模型写一句回来、卡住、结果、久留的话时，先看一眼最前面的窗口（最新心跳里的，排除名单里的不看；没有「屏幕感知」时取窗口场景里的；「屏幕感知」和「屏幕识读」都关着时不看）：眼睛和头看那扇窗（`observe`，触发 `speech` / `glance`），身体朝窗口那一侧转 15°–30°（`face`，窗口越远转得越多；窗口在她身后时朝屏幕中间转），两者租期都是 6 s。模型吐出第一个字、写完那句话、或没出字就结束时，两者一起取消，眼睛回到用户，没有 `face` 的身体由渲染器自己转回正面；agentd 没做到时，租期一到渲染器自己结束它们。这个窗口不在她的窗口场景里、没有 `body_state`、或她处在指引、让路、安静舞台等级别时不看。每次开始、结束、跳过在问候这条线的 trace 里记一条 `glance`。模型的 `avatar_face` 没有参数，走同一条路看一眼最前面的窗口，租期到了自动转回。

## 自有会话

`POST /sessions` 和派活都能创建 Claude、Codex 自有会话。派活由 `character_agent/job_runner.py` 直接调用 `SessionManager.create`。

- Claude：常驻 `claude -p --input-format stream-json --output-format stream-json --verbose --replay-user-messages --permission-mode <模式> --settings <state-dir>/own-claude-settings.json`。settings 由 agentd 写（0600），所有 hook 指向本 agentd，PermissionRequest 的 timeout 是 30 天，权限请求出普通审批卡，卡的 `display_session` 是 `own:<hex>`。只读模式用 `default`，要不要问由 Claude 自己决定，第一句话末尾写明只看不改（`LOOK_ONLY`，Codex 也有）；工作区写入模式照设置 `approval_mode`（见[工具网关](tool-gateway.md#动手前要不要问)）。打断写带 `cancel_queued` 的 `control_request` `interrupt`，CLI 还没读到的补充也一起收回；之后到的 `result` 算停下，不算出错。
- Claude 的一轮在没有子智能体干活、而且之后的结果到了时才结束（`claude_runner.py` 的 `Turns`）；它留着运行的命令（比如服务）不等。结果是失败，或用户停止时，立刻结束。子智能体说的话不算会话的话。
- Codex：`codex app-server`，`thread/start` 按模式带策略：只读模式只带 `read-only` 沙箱，其余照用户 `config.toml`；工作区写入模式的沙箱、审批策略和审查方照 `approval_mode`。`item/commandExecution/requestApproval` 和 `item/fileChange/requestApproval` 开审批卡，允许回 `accept`，本会话允许回 `acceptForSession`（无害的命令，和不删不移的文件改动），拒绝或取消回 `decline`；`item/permissions/requestApproval` 和 `mcpServer/elicitation/request` 也开审批卡，卡上放不下或要填表单的直接拒绝；其他服务端请求回错误。子智能体的线程也走这条连接：它的审批照样出卡，它说的话和它那一轮的结束不算会话的。打断给会话的线程和这一轮里开始、还在干活的每个子智能体各发 `turn/interrupt`。Codex 打断一轮后，那一轮的命令还会接着跑，所以 agentd 再列出各线程的命令（`thread/backgroundTerminals/list`），结束这一轮里开始的，子智能体的也算（`thread/backgroundTerminals/terminate`）；更早的轮留下的，比如一个服务，不动。没有这两个调用的 Codex，命令都留着。它给用户的提问（`item/tool/requestUserInput`）变成她那件活的提问卡，这一轮停下，回答作为下一轮的话送去；Claude Code 启动时关掉 `AskUserQuestion`，问题写在它的汇报里。用户点停止后 `STOP_WAIT` 秒内没有结束这一轮的程序连同子进程一起结束，下一轮按原会话 id 续上。
- 子进程环境去掉 `AGENTD_`、`AAC_` 开头的变量和外壳只为 agentd 加的变量（`AGENTD_ADDED_ENV`），其余沿用 agentd 的（包括 `ANTHROPIC_API_KEY`）；用哪种登录由用户自己的 CLI 决定，Claude Code 选了 API Key 时除外，见下一条。
- Claude Code 的 `auth_source` 是 `api_key` 时，对话、后台、自有会话和协作里的 Claude 都带同一份 `--settings`（`claude_runner.key_settings`）：`apiKeyHelper` 是一条从系统凭据库取出这一个 Key 的命令（`tools/saved_key.py`），地址固定为保存 Key 时的地址，用户设置里别的密钥、网关和云服务开关置空。参数、环境变量和设置文件里都没有 Key，Claude 运行的命令也看不到它。环境里继承来的登录变量由 `key_env` 去掉；其中 `CLAUDE_CODE_ENTRYPOINT` 会让 CLI 越过 Key 改用订阅。自有会话的这份设置在 `own-claude-key-settings.json`，换了来源后，会话从下一轮起用新的；用过 Key 的自有会话（记在 `own-claude-key-sessions`）之后都带 `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG`，否则 CLI 拒绝接着做另一个账号开始的会话。Key 换掉后，旧命令取不到东西。服务回 401 时立刻结束这一轮，不等 CLI 自己的重试。不用 `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`：打开它后，CLI 每条命令都要问用户。
- 没有子智能体在干活的进程，空闲 10 分钟回收；下一条消息用 `--resume <session_id>` 或 `thread/resume` 接上。

## hook 安装

`tools/install_hooks.py`（只用标准库）往用户级 Claude Code 设置里加一个 hook：同步的 PermissionRequest hook，让 Claude 的权限请求变成桌面审批卡。审批卡还要「智能体会话」（`coding_sessions`，默认关）开着：关着时 `/hook/claude` 对用户自己的会话回 `{}`，用户关掉它时删掉这个 hook，启动时见它是用户关的也删；它从没开过，或设置文件损坏、读不了而用了默认值时，hook 留着。Codex 没有 hook，审批留在它自己的界面里。agentd 通过两边的会话日志看到会话，不靠 hook。

```sh
python3 agent/agentd/tools/install_hooks.py --dry-run     # 只打印要改的，什么都不写
python3 agent/agentd/tools/install_hooks.py               # 安装；再跑一次什么都不变
python3 agent/agentd/tools/install_hooks.py --uninstall   # 只拿掉它加的，旧 hook 也拿掉
```

- 这一组：`{"hooks": [{"type": "command", "command": <一行命令>, "onFailure": "continue", "timeout": 65}]}`，追加到 `PermissionRequest`。Claude 等审批卡；agentd 在 60 s 审批等待内回话，hook 失败时 Claude 弹它自己的权限对话框。
- `/hook/claude` 只把 PermissionRequest 做成审批卡。agentd 自己跑的会话的其余 hook 记进会话登记；别的会话的非审批 hook 回 `{}`，不记录。她自己的聊天和任务另有审批卡：那里的 Claude 带着环境变量 `AGENTIC_COMPLEX_OWN_RUN`，转发器见到它就不转发。
- 命令：`<Python> <agentd>/codex_hook_forward.py --endpoint /hook/claude --timeout 62 --url http://127.0.0.1:48800 --token-file <hook.token 的绝对路径>`；转发器把 agentd 的回复（审批卡的决定）打印出来。Python 默认是运行安装器的那个；token 默认在 macOS 的 `~/Library/Application Support/AgenticComplex/agentd/`、Windows 的 `%LOCALAPPDATA%\Agentic Complex\agentd\`。`--claude-settings`、`--url`、`--token-file`、`--python`、`--forwarder` 可以换。
- 给了 `--hook-script <路径>`（文件名必须是 macOS 的 `agentic-complex-hook`、Windows 的 `agentic-complex-hook.cmd`）时，命令用这个脚本代替 Python 和转发器，参数不变。外壳给用户的安装命令都这样装，指向 `<支持目录>/bin/` 下的脚本，并在每次启动 agentd 前把脚本改写成调用当前 agentd 的转发器，所以 agentd 换了位置 hook 照样能用。
- macOS 上 Claude 用 `sh -c` 跑命令，按 `shlex` 转义；Windows 上这一组加 `"shell": "powershell"`。
- 只认自己的组：在 `PermissionRequest` 上，组里只有一个命令型 hook，用这次的 `--url` 和 `--endpoint /hook/claude` 跑转发器（或 `agentic-complex-hook` 脚本）。用户自己的键、组和 hook 都不动、不换顺序；自己更早的审批组原地换新。`--uninstall` 删掉这一组。
- 写法：经同目录临时文件改名替换，保留原权限；新建的文件为 0600。JSON 读不出、形状不对，或别的程序在读和写之间改了它时退出 2，文件不动。`--dry-run` 打印自己的组的 diff，每加一组一行 `+ <事件>`、每删一组一行 `- <事件>`，再加上数目。
- 功能页「Claude Code 桌面审批」的「卸载」走 `POST /integrations/hooks/disconnect`，`target` 只收 `"claude"`，回 `{"target", "installed": false}`；`/diag/state` 的 `hooks.claude.installed` 表示 Claude Code 设置里有没有审批 hook。外壳经 `app.info` 的 `hookInstallSteps` 把安装命令交给网页功能页，命令用宿主解析出的 Python 和 agentd 组件里的 `tools/install_hooks.py`。

### 手动接 hook 测试

把 hook 装进一次性设置文件，让一次性的 Claude 用它。Claude 默认的 auto 模式不出审批，测审批要 `--permission-mode default`。

```sh
mkdir -p /tmp/agentd-test/claude && cd /tmp/agentd-test/claude
python3 /ABSOLUTE/PATH/agent/agentd/tools/install_hooks.py --claude-settings /tmp/agentd-test/claude/settings.json \
  --token-file /tmp/agentd-test/state/hook.token
claude --settings /tmp/agentd-test/claude/settings.json --setting-sources '' --permission-mode default
```

观察：

```sh
UI=$(python3 -c 'import json;print(json.load(open("/tmp/agentd-test/state/ui-runtime.json"))["ui_token"])')
curl -s -H "Authorization: Bearer $UI" http://127.0.0.1:48800/state
curl -N -H "Authorization: Bearer $UI" http://127.0.0.1:48800/events
```

这里假设 agentd 以 `--port 48800 --state-dir /tmp/agentd-test/state --plugin-on coding_sessions` 运行。

## 注意力时间线

存储在 `<state-dir>/attention.sqlite`。时间线区间保留 7 天，按天汇总的表（`rollup`、`clips`）保留 30 天（config.json 的 `history_retention` 更短时按它）。合并规则照 ActivityWatch：

- 同一 bucket 里数据相同、时间落在上一段末尾 5 s 内的心跳并进上一段；超过 5 s 的空档算 unknown，不用上一个状态补。窗口变了时，上一段延到切换时刻。
- AFK：由 `user_now` 判断（离开、锁屏或睡眠），随心跳交给 `ingest`。
- 注视：默认算前台窗口；5 s 内在另一扇窗上滚动或点击过、之后没有按键时，算鼠标所在窗口；同一窗口 ≥ 5 s 算注视。
- 窗口标题和网址只在 `share_screen_text` 开着时给「嘴」、进活动摘要；选中的文字由 `share_typed_text` 记录，给「嘴」还要 `share_screen_text` 开着。

黑名单文件 `blacklist.json` 由 `observation/blacklist.py` 的 `Blacklist` 读写，默认内容是其中的 `DEFAULTS`。文件缺失、读不了或损坏时，隐藏全部窗口。标题规则是纯文字，折叠大小写后标题包含它就挡住。`title_patterns` 只放以前版本留下的正则写法；还有一条时，窗口全挡。`mode` 是 `allow`（以前版本只读列出的窗口）时全部挡住，直到外壳告诉过用户，或用户在名单里移除它。`/blacklist` 不属于哪个插件，屏幕感知关着时也能读写。

## 窗口内容与上传预算

- 新配置的 `share_screen_text`、`share_typed_text`、`share_screenshots`、`share_background_screenshots` 默认都关；授予辅助功能或屏幕录制权限不会自动打开内容分享。
- 开启窗口文字并授权后，外壳在切 app、焦点变化、停止打字、停止滚动、空闲时按需发 `POST /context/text`。
- 读的是整个窗口。OCR 只要文字分享开着，在本机 helper 里跑，agentd 只收结果文字。
- 外壳发文字或截图前先查黑名单、`secure_input` 和无痕窗口，命中就不发；agentd 的丢弃是第二道检查。一个窗口被判为黑名单、无痕或 `secure_input` 后，agentd 不再给它发请求。
- 窗口事件触发文本更新，显式识读按需查询。文本变化、窗口得到焦点后，agentd 按固定规则（`need_image`）判断是否需要图像：AX 和 OCR 的可读文字都少于 200 字时升级，画布、视频、远程桌面、游戏和图形设计类窗口不论文字多少都升级，每个窗口的每个文档先要一张；之后这个窗口仍在最前面、仍需要图像且用户在场时，每 5 分钟再要一张，留给那段时间的十分钟小结看。`share_screen_text` 关着而 `share_background_screenshots` 开着时没有文字可判断，每个前台窗口都要。外壳读完整窗后，按 16 单位的格子算出有文字的叶子节点（有 label 或 value 的无子节点）盖住窗口面积的比例，和窗口面积一起作为 `text_area_ratio`（0–1）、`window_area` 随 `/context/text` 发来（两个都给或都不给；OCR 不给）；比例低于 0.35 且窗口面积不小于 640×480（macOS 为点，Windows 为物理像素）时也升级，字再多也一样，用于边栏字多、主体是画布、图片、视频或地图的窗口。
- 截图上限：滚动 24 小时内用户要看的和后台的合计 ≤ 1500 张；后台的另外要求和上一张间隔 ≥ 5 s。
- 用户做过、读到和输入过的东西只存一份：`timeline.sqlite` 的 `timeline` 表（`observation/timeline.py`），整行留 24 小时。这里和下面两条的时限在功能关着时照样到点清（`daemon/announce.py` 的 `expire_stored`）。外壳的 `TimelineRecorder` 是唯一的记录者，经 `POST /context/timeline` 送来窗口、点击、快捷键、输入位置（`focus`）、输入的文字和选中的文字；`/context/text` 的窗口文字由 agentd 写进同一张表。`share_screen_text` 关着时只留 `focus`、`text_input` 和 `selection`，不带窗口标题、网址、文档和控件文字，也不改「现在在哪个窗口」。摘要、当前窗口、手头的项目和刚输入的话、搜索和回顾都读这张表。
- 用户的智能体会话每一步在 `activity.sqlite` 的 `coding_entries` 里记一行（`sessions/coding_log.py`）：谁说的、哪个工具、一行摘要。文字留 24 小时，行留 50 小时，工作记录从这些行写出。密钥先遮住再截短。她用 `coding_sessions` 工具（`services/coding_sessions.py`）列出和阅读用户自己的会话：正文由 `sessions/transcript.py` 从 Claude Code、Codex 自己的记录倒着读，不另存，只到这个会话在 `coding_entries` 里最早一行为止，所以清除记录、关掉分享后都读不到。她主动说的话记着是哪个会话（`proactive_log.subject`），用户回复那句话时把这个 id 交给模型。
- 截图存在 `activity.sqlite` 的 `observation_frames`：图片 2 小时，行 24 小时。每 10 分钟的一次小结（`observation/summary.py`，用途 `observation_summary`）读时间线的记录、这段时间最多 4 张截图和她手上的任务列表，写出小结，同时返回有变化的任务（标题、状态 `working|blocked|waiting|result`、进展、下一步）；不为任务另外调用模型。
- 任务存在 `observation_analyses`，按角色分开，每条记着写出它的十分钟小结；其中任何一份小结没了，任务就不再读出。任务最后一次有进展后 8 小时不再给出。用户否认过的任务 24 小时内不再出现。小结晚于那段时间结束 5 分钟才写成时，只更新列表，不通知主动开口。
- 用户在做什么只有一份判断：`observation/user_now.py` 的 `judge()`，取值 `away`、`sharing`、`meeting`、`gaming`、`watching`、`coding`、`typing`、`reading`、`other`，并记下依据（`why`）。它由外壳每拍的 `/user/coarse`、最前面的窗口、浏览器当前页和用户的更正算出，不读自己上一次的结论；新结论持续 3 秒才生效，离开、共享屏幕、开会和用户的更正立即生效。被排除的窗口和密码框不给出种类，更正也不改变它们。更正针对最近一个可以读的窗口（用户在应用自己的页面上更正，那时最前面的是应用自己），只对那个窗口有效，不盖过离开、共享屏幕和开会。最前面的窗口不可读时，`GET /diag/state` 给出的是那个最近可读窗口的判断。用户在应用自己的页面上发来的一句，材料里也用那个窗口的判断、项目和刚输入的话，前提是它紧接在这一页之前、10 分钟内还在最前面；中间隔着被排除的窗口或密码框就不给。她自己的想法和离开前的记录仍按最前面的窗口算。
- 会话在等批准、命令失败是附在判断旁边的事实，不是一种活动。`GET /diag/state` 的 `context.activity` 给出当前判断和依据。
- `share_screen_text`：现场情况里带上焦点窗口最近 300 s 内收到的文字。图片请求按原因看两个开关：用户要看的（`look`、`look_window`）看 `share_screenshots`，后台的（`judge`）看 `share_background_screenshots`，后者只在「屏幕感知」开着时有效。用户要看的那张图随这一轮的提示直接交给作答的内核；作答的模型不收图时，由后台用的模型先描述成文字。之后 300 s 内的轮次得到这张图的观察编号，用 `observation_image` 再打开；没存下的图（暂停时、「屏幕感知」关着时）只给那一轮。`share_screenshots` 关着时要看的窗口记为 `vision_off`，改要窗口文字。存下的每帧截图记着它靠哪个开关，关掉那个开关后不再可读，由它得出的摘要一并删除。撤回任一共享权限会清空截图、推断的任务和原始屏幕时间线。十分钟小结、衍生记忆、每日和每周简报按各自用到的权限删除。只有撤回 `agent_sessions` 才会清除智能体会话的步骤。仅关闭「屏幕感知」会保留已有记录，关闭期间撤回权限仍会清理。

## 交互档位

设置 `interaction_preset`（`balanced|active`，默认 `balanced`）只控制她每天主动开口的次数上限。它不延迟用户的直接请求、停止和拖拽，不增加单次输出 token。`GET /diag/state` 的 `interaction` 返回实际参数。

| 档位 | 每天最多主动说几句 `day`：想法 / 久留 / 回来 / 卡住 | 需求累积倍率 `need_rate` | 走向焦点窗口的概率 `focus_walk_probability` |
|---|---|---|---|
| `balanced` | 30 / 15 / 10 / 5 | 1.0 | 0.5 |
| `active` | 60 / 30 / 20 / 10 | 1.0 | 0.5 |

## 她主动说的话

早安和生日问候以外，她自己要说的话都走 `character/thoughts.py`：触发带着种类、所说的那件事和材料，同一件事只说一次，不论从哪个种类来。

| 种类 | 触发 | 谁写这句话 |
|---|---|---|
| `back` | 离开满 10 分钟后回来；没有智能体会话的消息时，2 小时内只问候一次 | 模型；没有可用的模型时用角色卡的 `greeting_back`，再没有就只有[她自己的短声](voice.md#她自己的录音) |
| `stuck` | 十分钟小结发现一件事卡住；卡没卡住只由小结判断 | 模型 |
| `result` | 十分钟小结发现等的事有了结果 | 模型 |
| `comment` | 在同一个窗口停留 3 分钟，每次停留一次 | 模型 |
| `activity`、`started`、`needs_input`、`error` | 换了一类活动；智能体会话开始、等人、出错 | 模型 |
| `check_failed`、`session_error`、`turn_done`、`approval_wait`、`run_quiet`、`repeat` | 智能体会话的结果与等待、重复做的事 | 现成的句子 |

- 选了「仅响应对话」、这一组被静音、到了当天上限，或 `moment` 说现在不合适时，`gate.check` 会拦下这句话，不调用模型。
- 现在不合适的先放着，过 2 分钟作废（十分钟小结发现的卡住和结果 15 分钟，回来的问候 10 分钟；用户不在时结束的会话等到他回来）。时机一到 `tick` 一件一件地说：各个会话和各件有结果的事都说，其余每类只说最新一件，用户不在时结束的会话也只说最新一个。
- 她在说话、正要回复、跳舞、坐在牌桌或正在想另一句时，要模型写的话先等着；只有引擎在干活、她 5 秒没有出一个字时（`talks`）不算；现成的句子马上出气泡，她空着才出声。已经有话的一句不等模型还在写的那一句。
- 模型写一句时可以带一种情绪（`EMOTIONS`），传给语音、头顶气泡和脸；没有声音时只有气泡和脸。不认识的值当作没写。开心、平静、难过这三种，气泡用角色包游戏资料里写的那个（`bubbles`），前提是应用里有这张图；没有时，平静不出气泡，开心和难过用大家共用的。平静的句子先用意图的气泡（想、不确定、答应、提议），意图没有气泡才用平静的。
- 一件事只写一次，模型可以答不说。写好以后时机不合适，写好的话留着用。内核用不了时，这句话等到内核恢复，或者等到过时作废。排在别的后台调用后面时也一样，只有过时或不再成立才作废。别的失败就此结束，`thought.dropped` 记下错误码，不记成 `silent`。
- 没有载入角色时，用户做的事不会让她开口。
- 她用气泡和声音说出想法，`proactive_log` 记一行。删掉对话或全部历史时，她在对话里汇报的话只留时间和种类。不理她不算反馈，模型也不会知道；关掉气泡只写进下一次的材料，不会让她少说。点「减少此类提示」后，当天每个同种想法有一半机会被选中，同组其他想法不受影响。
- 她主动说的话和对话互相知道：写一句时，材料里有当前对话最近两轮（`History.exchanges`）；用户发来一句时，材料里有上一句以后她主动说过的话（`ProactiveLog.thoughts`，最多 5 句）。两边都经 `EgressPolicy` 遮蔽。删掉对话、历史或记忆后，正在写和还没说的一句重写，说过的不再给模型。
- 「屏幕感知」关着时没有 `comment`、`stuck`、`result`、`activity`，其余照常，材料里没有窗口、标题和应用名，除非最近两轮对话里提到。
- 用户生日那天，她出现在桌面上以后写一封信放进信箱，一年一封（`daemon/rituals_glue.py` 的 `letter_due`，`character/letters.py`）。信由后台模型写，材料只有她记着的关于用户的事，不含聊天记录；写完时其中一件已经不在，就不存。它存在 `agentd.sqlite` 的 `letters`，不出声，也不经过 `gate`。

## 她的心情

`character/mood.py` 的 `Mood` 为每个角色各记两个数：愉悦和活跃，都是离她平时多远。只放在内存里，重启后从平时开始。它不参与她说不说话：`gate` 和 `signals` 不读它，`thoughts` 只把它放进写这句话的材料。

- **来源**：摸头、捏脸、拖动、喷水（`POST /interaction/record`；喷水带着这一次累计喷了几秒，之后每 5 秒再报一次 `spraying`，它不是触碰：agentd 听到满 10 秒让她说一句，满 45 秒扣心情，之后的水不再加心情；0 秒的 `splash` 开始新的一次，换了角色以后还报上一个角色的、比已报的秒数小的，都不算），点她（`POST /interaction/tap`，点头算摸头，点脸颊算捏脸，点别处算一句闲聊），送礼，会话和任务的结果，打完一局牌，用户离开后回来。`mood.EVENTS` 是每种事的分量，礼物再按她的口味加重（见下面「礼物」）。用户说的话见下一条。渲染器和点击在 2 秒内报的同一种触碰只算一次；同一次结束由 hook、`session_failed` 通知和任务事件各报一次时，`Behavior.event` 按那一轮只算一次。服务连不上、限流、额度用完、没登录（`transport.UNSERVED`）不改变心情，但她仍有当场的反应；取消和重启打断的任务不算结果。
- **用户说的话**：回答用户打字或说的话时，模型在意图标记后可以写一个 `[felt:种类|强度]`（`brain/markers.py` 的 `FELT`），说这句话对她做了什么。没写、写错、写在代码里或被截断都算一句闲聊（`chat`），写了几个只认第一个。每句话在 `Line._feel` 里算一次；模型还没开始答就被打断的不算。她替用户写的话（按钮、问题的选项、插件的提示词）只算闲聊；她主动说的话和事件台词不要求这个标记，写了也不算。前台在干活时，用户再说的一句由旁路回答计入；这以后，前台那一轮只有第一步（用工具或另起一段之前）写的标记还算，算的是它自己那句话，再往后写的可能是在说新的一句，不算。标记不显示、不读出来，写进历史、运行记录之前去掉；引擎自己的会话里还留着。协作（`live/`）里说的话不计入。
- **表情**：角色包里有表情时，模型回答用户打字或说的话可以在末尾写一个 `[sticker:名字]`（`brain/markers.py` 的 `STICKER_RULE`）。提示词列出每张的名字和它对用户的意思（`ui/stickers/stickers.json` 的 `means`），由模型按意思挑；她主动说的话不给这份清单。除此之外，每个角色还可以加上用户上传的专属表情（`imports/stickers/`，由 `character/stickers.py` 和 `/characters/:id/stickers` 管理）以及所有角色共用的官方通用表情（`--shared-stickers`）。一句只认一个，不在清单里的名字去掉。标记不显示、不读出来；这一句的 `final` 事件和对话记录带上 `sticker`，对话页、桌面气泡、通讯浮窗和字幕条都会把图画在她的话下面。清单里带 `fan` 的不是游戏官方画的：设置「同人表情」（`fan_stickers`）关着时，提示词不列它们，对话页和桌面浮层也不画以前发过的；官方通用表情和用户上传的不受影响。
- **战术表情**：用户在对话页「＋ › 战术表情」里点一个就发出。单子是同源的 `game-ui/emotes/emotes.json`（`ui-bridge/desktop.mts` 的 `Emote`），没有这份文件时没有这一项。消息的文字是它的意思（界面语言），`emote` 带上它的 id 和她该怎么应：哪几个短声、什么意图和情绪。`answer_emote`（`daemon/recorded.py`）在这一轮开始前停掉她正在说的话或录音，放一个短声，让脸和身体跟上；模型只读到文字，她的回答等短声放完才出声。这段文字不当口令，也不改变回复语言。没有可用的模型时只有这一下，返回 `{"command": "emote"}`，什么都不存。存下的那一轮带 `emote`（id），对话页据此画图，没有图时显示文字。
- **给模型的一句话**：不是 `normal` 时，每轮材料和 `thoughts` 的 `evidence.mood` 里有一句她现在的感受（`Mood.feeling`），30 分钟内还带起因，并写明用户问起才说。起因只有触碰、送礼、任务、牌局和用户回来这几类，对话里的事不写；材料里本来就写了那件事时（见下面「一起做过的事」），这一句只指向它。`normal` 时一个字都不加。角色卡里固定的 `MOOD_RULE` 说明感受只影响怎么说，不影响说不说、说多少、帮不帮忙。
- **回到平时**：读取时按过去的时间衰减，没有定时器。愉悦的半衰期高于平时 40 分钟、低于平时 15 分钟，活跃 20 分钟。同一种事重复发生，每次的分量变小；单独一件事到不了 `happy` 或 `low`。活跃另有 150–240 分钟一轮的缓慢起伏。
- **心情词**：愉悦的 `low`、`down`、`pleased`、`happy` 优先，都不是时看活跃的 `lively`、`lazy`，其余是 `normal`；`delighted` 是外露多的角色的 `happy`（见下面的 `outward`）。词随行为 tick 发到桌面状态的 `body.mood`，起因放在 `body.mood_why`（`Mood.why`：只有 `WHY` 里的几类，30 分钟内有效），图标的悬停文字用它；C1 的 `mood` 只管她的脸，不打断正在播的动作，取的是 `Mood.face`：`low`、`down` 只在坏事发生后 60 秒内（`SAD_FACE`）上脸，之后脸是 `normal`，图标、语气和选活动仍按原来的词；例行活动挑下一个时，`routine.LEAN` 按它给各活动的分数乘一个 0.65–1.45 的系数，能选的活动不变。她站着待机时，`chooser.MOOD_POOLS` 按它把动作库里 `mood.low`（`low`、`down`）或 `mood.lively` 那组动作混进待机动作，两次至少隔 5 分钟；没有这一组的角色照常。
- **性格参数**：角色包的卡里可以有 `temper`：`energy`（平时的活跃）、`joy` 和 `hurt`（好事、坏事的分量）、`recover`（愉悦回到平时的快慢）、`outward`（外露多少）、`reactions`、`likes`。没写的按平常值（`mood.Temper`），用户自己的模型做的角色没有这一项。用户的改动存在 `PUT /characters/<id>/binding` 的 `persona.overrides.temper`，和包里的按子项合并（`binding.bound`），去掉一项就回到包里的值。范围和名字写在 `persona-overrides.json`，接口和 `check_card` 都按它校验。改完立刻生效，不动当前的心情（`Mood.take_temper`）；换角色、她的包换新版本时也一样。
- **`outward`** 不改数值，只改心情词：低于 0.8 时 `happy` 显示成 `pleased`、`low` 显示成 `down`，高于 1.2 时 `happy` 显示成 `delighted`。`energy` 超过 ±0.12 时，她平静下来的词就是 `lively` 或 `lazy`。
- **`reactions`** 是脸上最先出现的情绪，`null` 表示由她自己决定。`praise`、`insult` 在回答用户的系统文本里各写一行，由模型写 `[emotion:]`。算数的 `pat`、`pinch`，以及任务失败的那一刻（不等她的反应动作：出错的会话在等用户时动作要排队），走 `first_face`：发一条没有台词的 `clause_intent`，脸上显示 3 秒（她正在说话时不换脸），头顶冒对应的气泡。失败后的反应动作有这种情绪的片段就用，没有就用难过的。
- **`likes`** 和 `LEAN` 一起乘进例行活动的分数，合起来夹在 0.65–1.45。
- **`mood.changed`**：词变化时记进 `trace_events`，只有前后两个词、两个数和大类（`touch`、`talk`、`task`、`play`、`return`，随时间变回来时为空），不记具体是哪件事。不留记录的临时对话改变心情时不记。`thought.dropped` 带当时的心情词，用来比较各种心情下她选择不说的比例。
- **「心情变化」开关**（`mood_changes`，`Mood.switch`）关掉后什么都不收，词固定是 `normal`，不记 `mood.changed`；系统文本里没有 `[felt:]` 的规则和 `MOOD_RULE`，材料里没有心情那一句。`reactions` 和 `likes` 照常。关和开都从平时开始。
- **`GET /diag/mood`** 给诊断页：现在的词和两个数、`trace_events` 里最近 20 次 `mood.changed`，以及近 7 天没出现过的心情词（只列她的 `outward` 能显示的）、例行活动和主动发言的种类。只在页面打开时读。
- 她隐藏时什么都不收，也不更新；切换角色时各记各的。清空记忆后回到平时。

## 一起做过的事

`character/together.py` 的 `Together` 记下对话历史里没有的事，用户问「你刚才笑什么」「上一局谁赢了」时她答得上来。每个角色各记各的，只放在内存里，重启后没有。它不受「心情变化」开关影响。

- **记什么**：摸头、捏脸、拖动、喷水和送礼（带礼物的名字、说明和合不合她口味），和心情在同一处收；用户让她跳的舞（`POST /behavior/action_played`，由外壳转来渲染器的 `action_played`；歌名取自 MMD 舞蹈库，只有同一支舞报 `completed` 才写跳到了最后，其余不写怎么结束）；打完的牌局，带谁赢了、剩多少血或几张牌；没打完就离开的牌局，隐藏她也算离开。
- **留多少**：最近一小时里最新的 6 件。同一种事在 10 分钟内再发生，和前一次合成一件并计次数；牌局每局单独算一件。
- **给模型的一行**：回答用户的那一轮（`text`、`voice`）的材料里有一行，写每件事和多久以前，经 `EgressPolicy` 遮蔽。她主动说的话没有这一行；没有事时一个字都不加。不为它调用模型，也不写进长期记忆和 `trace_events`。
- 她隐藏时什么都不收。清空记忆时一起清掉。

## 她身上的衣物

用户用鼠标换下、恢复她的衣物时，她自己知道。渲染器在一件开始被拉、离开她、回到她身上时各报一次 C3 `garments`，带上现在手里是哪件、哪些不在身上、哪些在地上；外壳转成 `POST /interaction/garments`，只转给 agentd 正在扮演的那个角色，agentd 重启后再报一次现状。`character/outfit.py` 的 `Outfit` 只把它放在内存里：不计入触碰次数，不进日报和长期记忆。她隐藏时、「衣装互动」关着时，什么都不算。

- **心情和脸**：隔了 5 分钟以上的第一次拉动是 `tug`，脸上惊讶；2 分钟里拉 5 次，或一共拉满 30 秒，是一次 `tug_annoyed`，到下一个 5 分钟之前不再有；用户把衣物放回她身上是 `dressed`。都不出声。开关、「恢复着装」、换装和她自己用工具换的只更新现状，不动心情。
- **偶尔一句**：手停下 8 秒后，有三分之一的机会说一句，10 分钟里最多一句。免打扰、通话、全屏、跳舞、牌桌、协作和她正说话或干活时不说，错过的也不补。
- **给模型的名字**：种类按 `garments/rules.json` 的 `garmentNames` 从开关的名字认（鞋、袜、手套、袖子、外套），加上左右；认不出的只说在哪条手臂或腿上。作者起的名字不给模型。
- **聊天里**：回答用户的那一轮，材料里有一行写哪些不在身上、哪些在地上，都穿着时一个字都不加。`avatar_outfits_list` 的 `off` 是同一份，`put_on` 是让它回到身上的开关值；没有开关的，或一对里只换下一只的，是 `null`，只有用户能放回去。

## 她正在做的事

牌局和日常由自己的线程推进，不经过她的模型。`character/doing.py` 的 `told()` 在用户和她说话的那一刻读一次现状，写成一段材料，注明「以这条消息为准，之前说的作废」，因为引擎的会话留着旧材料。没在做事时一个字都不加。

- **牌局**（`play/seen.py`）：从她的座位看到的样子。21 点是各家亮着的牌、点数和萝卜点，不含牌堆顺序。斗地主是军阀、各家张数、最近几手、她自己的手牌，以及她刚才压得住却没压；不含另外两家的手牌。一局结束后各家余牌公开。
- **她的态度**也写在这段里：想赢、不放水、手牌保密、和用户同边时怎么说。程序不检查也不改写她的回答。
- **日常**：哪个游戏、做完几项、哪些没成功，来自 `play/dailies.py` 的 `Run`。
- **桌面状态**的「打牌」「跟跳」「跳舞」和这段材料读同一张表（`BODY`），所以状态列上有的，她的模型也知道。
- **关键时刻开口**：每一步之后 `_moment` 看这一步有没有炸弹、爆牌、领先换人、剩两张以内或结束，有才调用一次模型，牌局材料同样附上。她正在说话、静音、免打扰或主动发言关着时不说，也不补说。
- **工具 `card_table`** 只有 `deal` 和 `leave`；抽牌、出牌和买东西只有用户的键能做。

加一项新玩法时，写明四样：公开的、只有她知道的、不给模型的，以及说话能改变什么；身体被占用的加进 `BODY`。

## 礼物

用户在轮盘的「动作 › 送礼物」里挑一件。单子是同源的 `game-ui/gifts/gifts.json`（`ui-bridge/desktop.mts` 的 `Gift`），页面只交出礼物的 id，外壳从这份文件取出名字、说明和标记，放进 `POST /interaction/gift` 的 `gift`。没有这份文件时不出单子，送出的是一件没有名字的礼物。

- **合不合口味**（`character/gifts.py` 的 `grade`）：角色包的 `game-data/profile.json` 可以有 `taste`。礼物的 `topics` 有一个在她的 `topics` 里就是 `liked`，`pick` 又在她的 `picks` 里就是 `loved`，其余是 `plain`。包里没有 `taste`，或礼物没有名字时没有等级，她和收到 `plain` 时一样高兴。
- **等级决定什么**：心情的分量（`loved` 3 级、`liked` 2 级、其余 1 级，见 `mood.STRENGTH`）；`loved` 时脸上马上高兴；回答由模型写，没有模型时用角色卡的 `gift`，再没有就用一声谢谢的短声。
- **给模型的话**：这一轮的文字写着礼物的名字，也留在对话历史里；材料里另有礼物的说明和合不合她口味。由角色卡的台词回答时不调用模型，她下一次回答用户时，从最近一小时一起做的事里得知同样的内容。几件礼物等在一起时，一次回答全部。

## 身体动作的抢占

她的身体动作来自选段器（待机层、小动作、衔接）、Director（走路、坐下、指引）、回复里的 `[motion:]`、环境库动作、用户的点击、拖拽和自播，以及让路。谁能替换正在播的动作，只由 Spatial 判断：

- 选段器（`motion/chooser.py`）没有自己的播放时钟。渲染器的回执说一段动作播完或到了可离开的地方，它才选下一段；没有回执、输入或到点的事，动作循环就睡着。一段动作整条发出：开始段、循环、收尾段是一个 `perform`，中间怎么接、混合多久由渲染器核心决定。超过九段的动作（只有用户自己改衔接才会有）分几次发：后一部分接在前一部分的最后一段或她保持的循环之后。渲染器播出一段（`running`）才记进它最近播过的动作；被拒的不算，过 1 到 32 s 再选。渲染器播不了的一段（`unsupported`：文件缺了或坏了）不再选，直到渲染器重新载入她的角色包。渲染器载入角色包、报告能做什么时，还没有回执的行为随快照再发一次：它已经收到的不受影响，载入时丢掉的这时开始。连续 3 段动作到期都没有回执时，agentd 写一条警告，也再发一次快照。
- 她站着或坐着没事时，选段器每隔 20–80 s 做一个小动作，有别的可选时不连着做同一个；从她现在的姿势开始的，和有过渡片段走得到的，一样会抽到，要硬跳过去的不抽。待机层只决定这时能抽哪些，角色包没有坐着的待机层时抽座位自己的动作。用户打字、开会、全屏或舞台安静时，间隔是三倍。同一个姿势保持 2–3 分钟后，同一活动在同样的站姿或坐姿下还有别的姿势就换过去，经过收尾段和开始段；站着放松时换成放松活动里的一个姿势，保持 20–60 s。
- 点击、会话状态、问候这类输入先记下，等她这段动作播完或循环走到收尾才演，最多等 60 s。问候、转头看这类动作里的循环播到它的 `hold_seconds`，没有就播 8 s，然后经收尾段离开。拖拽、用户自播、本地反应、牌桌、让路和优先级 2 及以上的指引立即生效。让路的走路由渲染器自己从选段器的片段手里接管身体。
- 正在播的一次性片段、还没进循环的链、正在走的短距离走路，不被优先级 1 及以下的提议替换。回复动作、库动作和生成动作（渲染器不支持让它们等）先在 Spatial 等着，那段动作播完或进入循环后发一次，过期时间按等待的时长顺延，发出后仍被拒就回执调用方。等待期间做不了的就作废：用户拖动了她，走路作废；带走位的动作在舞台上放不下了（`stay_in_place` 会收窄舞台）作废；她换了身体，库动作和生成动作作废。
- 前台全屏时 Director 按安静舞台处理：结束她的走动和坐姿，舞台安静时走到屏边；选段器仍在原地换姿势，次数约为平时的三分之一。转向和指引的走路不发。
- 离场、牌桌、用户自播、本地反应、站着让路和让路锁住她身体时，选段器不选动作；她的回复生成到开口之前，它不抽自己的片段。
- 她出现时（`character.enter`：启动时和换角色后）做登场动作，偶尔改做挥手、鞠躬或自我介绍。登场动作可以从蹲姿或空中开始，因为她本来不在画面里：渲染器先淡出，切到动作的第一个姿势，再淡入。它等到第一次知道用户在做什么才开始；隐藏、会议和全屏时不做，错过的不补。
- 一个角色第一次出现时（`character.debut`）改做更长的登场表演，带道具、特效和声音；没有这段的角色做登场动作。渲染器播起来才算演过（用户内容库的 `characters_met`），所以被隐藏、会议或全屏挡下的那次，留到她下一次出现。第一次写这项记录时，`character_came` 里列着的角色算见过，其他角色会演一次；删除一个角色的数据时也删掉这条记录。用户随时可以在动作页点它，或者叫她演。点击、拖动或让路会像结束别的动作一样结束它，声音跟着淡出。
- Director 在提议走路、坐下之前先问 Spatial 是否有不可替换的动作在播。例行活动到点时，等她手上这段动作播完再结束，身体一空出来就在同一个 motion 步里、先于选段器的选择开始下一个活动。它的「坐不住」小动作按一次性活动播放，从她全部小动作里抽；其中亮出的武器随即收起，只有警戒时才一直拿着。
- 她自己选的走动不穿过前台窗口，两边都会穿过时这一轮不走。走向焦点窗口的一段在用户离开那个窗口时结束，走向屏边的一段在安静结束时结束，都由渲染器用停步片段收住。例行活动让她坐下后，坐满这项活动的最短时长才走向新的焦点窗口。那个窗口要连续在前台 10 s 才算，她说话、替用户跳舞的时间也照样计。
- 她坐着时，选段器的动作都带 `within: <坐姿的 id>`，在坐姿里播，不结束坐姿；她要起身时不再选新的。坐着说话时不做手势；叠加层上只有用户回来时的问候，她被用户放到座位上时，这个问候不带 `within`。
- 用户离开 2 分钟以上再回来：站着时照选段器的问候和说明动作演，离开不到 10 分钟时先转向用户；坐着时抬头看用户并打招呼（有招手的角色招手），没有问候片段就点头。
- 一次性片段的结束以渲染器回执为准：收到 `running` 后按片段长度计时，过了长度再加 1 s 仍没有 `completed`，agentd 发 `behavior_cancel`（`expired`）。
- 说话开始时，正在播的一次性片段先播完，再换到她的说话手势所用的站姿（`pose-families.json` 的 `dialog`，角色包没有时用平时的站姿），说完留在这个站姿，直到该放松；说话手势用全身播，和游戏一样，手势里的循环段播一遍；从别的站姿起手的手势先接重心转移片段，接不上的和播完会坐下的不选。手势跟着这一句的情绪：agentd 从角色包的 `talk.<情绪>` 池里按权重抽。没写情绪的句子按意图对应的情绪抽（`motion/chooser.py` 的 `INTENT_FEELINGS`），再没有就用平常说话的 `talk.explain`；问候和点头各有自己的池 `intent.greet`、`intent.acknowledge`。这些池用户都能在动作编排里改：改过的照用户的列表和权重抽，没改的照角色包。智能体会话的状态（在想、在跑工具、出错、等批准）也从这些池抽，但不抽点头和问候，也不退到 `talk.explain`。没有 `talk.` 池的角色包，每种意图一个池，两句之间用 `speech.gesture`。只要还有别的手势，就不连着做同一个。下一句的手势等正在播的动作播完，等着的只留最新的一个，那一句说完还没轮到就不播。没有句子手势时，两个手势之间隔角色包写的 `speech_gestures.interval_seconds`，从上一个播完算起；这时的情绪沿用最近一句标了情绪或意图的话，直到她说完；这种情绪只有一个手势的角色不重复做它。
- 她坐着时，回复的全身动作不演，这一轮的提示也不要求模型写 `[motion:]`。用户开口的那一轮例外：地上的座位（角色有起身片段时）、她自己的例行活动选的窗顶，她先起身或下来，渲染器报告她站好后，`avatar_move` 的走路或 `[motion:]` 的动作才发出；用户把她放上去的座位她不离开。她自己在走路时，不论谁开口，走路和动作都等那段路走完。用户叫她走的 `short_walk` 带 `hurry: true`，渲染器在路够长时用跑；她自己决定的走路不带。
- 她的身体能不能用，以渲染器的 `body_state` 为准：`blocks` 含 `body_locked:give_way` 时，凡要她身体的提议都按 `give_way` 拒；选段器的取景在 `blocks` 含 `framing_fixed` 时为半身，否则（包括没有 `body_state` 时）为全身；`user_dances` 为真时她在跳用户放的舞；跟跳时视频里的人占着她的身体，由 agentd 自己记（`Spatial.follow`）。两样都算 `Spatial.dancing()`：别的动作等它结束，她不出声：提醒和待批准的事由外壳发系统通知，用户写的话只回文字；渲染器断开时外壳发 `null`，之前的状态作废；她原地转身（holder `turn`）时选段器的片段照常下发。
- 她坐在牌桌时（`Spatial.at_table()`，从开桌到她起身离桌；结算和选玩法时她还在桌上，用户离场或十分钟不动、插件关闭、她被隐藏才离桌）只打牌。坐下时，她主动说的话停下，实时协作和实时跟跳结束（跟跳由外壳停）。除了牌局里的关键时刻（`api/play.py` 的 `_moment`、`_bought`），她不主动开口，也不看屏幕，不记窗口文字和操作；用户要她看的照看。后台的模型调用（`semantic` 里有每日次数的几种）不开始，正在跑的取消，离桌后再做；到时间的定时工作也等到离桌。结果、提醒和智能体会话的事离桌后再说，卡片也到那时才出现；待批准的事和她的提问照常显示，响不响按跳舞时的办法。用户写的和说的照常回答并出声；说到每一句时她看向用户，意图是想和拿不准时看自己的牌（`Director.speaks`），表情跟着这一句的情绪；出牌动作照常，已经在跑的任务不停。
- 用户对她动作的改动只存一份：`<状态目录>/motion-edits/<角色>.json`（`motion/edits.py`），里面是动作开关 `switches`（`clips` 记着每个动作当时的片段）、触发里的动作 `lists`、进入混合 `blend` 和链的衔接 `links`，各只记与角色包不同的部分，选段器读角色包时叠上去，换新版角色包也留着。它经 `GET`、`PUT /behavior/motion_edits` 读写，动作页和动作编排用的都是它；外壳把 `links` 和 `blend` 转给渲染器（C3 `set_motion_overrides`）。保存触发里的动作、混合时间或链的衔接时要写明是照哪个角色包改的（`package_key`），装了别的包以后以 409 `stale` 拒绝，什么都不写。改了马上生效，不重建角色包，也不重启渲染器。关掉的动作所在的链不再被抽到；`required` 的动作不能关。不属于任何动作的链按它的第一个片段单独记。开关按这些片段跟着动作走：新版角色包给这个动作换了编号、把编号给了别的动作，或把它拆成几个动作，开关就作用在以这些片段开头的每个动作上；片段没有动作以它开头时，作用在含有它的动作上；不在任何动作里的，单独关它的链。早先的开关没记片段的，agentd 读角色包时补记。用户再改其中一个动作时，那一个以新改的为准，其余的不变。这份文件存在却读不出时，她照角色包的样子动，读取和保存都报错，不写文件。角色包里暂时没有的都留着：动作的开关，以及从触发里拿掉的动作（权重 0），直到用户把它加回来或恢复那个触发。`look_cursor`、`drag_sway` 两行是设置 `look_at_cursor`、`drag_inertia`，由外壳存在 config.json。
- 装新版角色包时，`Library.install` 手上同时有旧包和新包，就比一次内容（`character/pack_changes.py`：设定、性格参数、参考音、外观、动作、触发和其中的权重、链的衔接），在目录写上新包之前把不同的写进角色库的 `user/<角色>/imports/update-<包文件名>.json`：用户上次看过的版本 `from`、每行一项的旧值和新值。每个包一份，清理时只留装着的那个包的，所以装到一半停下，卡也总是目录写着的那个包的。读不了其中一个包、或这份文件写不进或读不出时，照常安装、撤销和修改，只是没有卡。`GET /characters/<id>/update` 把它和用户现在的改动对照，给总览里的更新卡：两边都改了的、新版没有了的、用户编排过的触发里新加的，其余只给总数；没有这份文件就是 null。新版不带动作时，用户改过的动作和触发列为没有了的。新版没有的外观全部给出，页面只列她原来穿着的那套（外壳名单里的 `lostLook`）。参考音只比正在用的语音服务的选择；某种情绪被用户设成用平时的参考音时，拿平时那段和新版的比。卡没关又更新时两次的差别并成一份，改回原样的去掉；前一次带来、后一次又拿走的动作、触发、外观和参考音算没有了的，因为用户可能在中间选过。`DELETE` 同一路径加 `?version=<卡上的版本>` 就是关掉卡，版本对不上时不动新的那张。「用新版的」没有自己的接口：页面经各自的保存接口去掉用户那一条改动；用户录过自己的参考音时，改为写明新版的那一段，否则会改用他录的。撤销更新把这份文件也放回原样。
- 循环片段每播完一圈，渲染器回一条 `cycle_end`，选段器据此知道什么时候能离开循环，Spatial 不把它写进 `trace_events`。
- 动作编排页列出的都先由 agentd 查过。`GET /characters/:id/motion-graph` 按触发写明哪些链放进去不会播（`motion/editor.py` 的 `refusals`，和选段器同一个判断；只有活动的触发不能改，没有这一项），每个触发归在哪一类场合（`scene`：你、说话、工作、平时；没有东西会让她做的为空），以及片段的名字、角色包里的说明和标签；触发会抽到、包里却没有自成一条链的动作，这里补成一条；`PUT /behavior/motion_edits` 对 `lists` 里不会播的动作逐条在 `adjusted` 里报原因。角色包自己放在那个触发里的动作照常播，不查，只有待机时她没有路走到的除外。没有东西会读的触发不列出来：点胸口、点腰，以及角色包指定了拎起和放下的片段时的这两个触发。片段名超过 64 字节的动作从不抽到，因为 C1 消息装不下。一个触发里的动作全都播不了时，她在那里就不做动作，角色包原来的不会回来。`POST /characters/:id/motion-graph/fits` 答一组衔接改动里哪些会被接受，和保存时同一个检查（`chain_edit.py`）。
- 渲染器回报的 `unsupported`、她是否在说话、是否在让路，各由 Spatial 判断一次，Director 直接问 Spatial。

## 权限与生命周期

- `observation.privacy.ConsentPolicy` 是采集缓存和出站共用的实时权限版本。`--privacy-config` 指定的配置可以收窄启动能力；文件缺失、损坏或替换中一律拒绝分享。关闭某项分享或收窄范围时，清掉旧缓存、待处理观察和相关生成，拒收迟到的结果；重新开启不恢复旧缓存。配置里的 `settings_defaulted` 列出损坏的设置换成默认值以后、用户还没动过的分享开关（一个都没动过时是 `true`）：它们关着不算用户关的，启动时不删已存的内容，照保留期过期。外壳保存设置后发 `POST /settings/changed`，agentd 重读这个文件并比较权限。
- 角色对话在真正打开模型流前再查一次代际；取消时先断开底层连接。已经发给模型的请求撤不回，但之后的分句、迟到的输出和取消后的历史追加都会被拦下。
- `sessions.own.SessionRun` 覆盖 CLI 握手前的启动阶段。停止和退出都会锁存取消；迟到建好的进程会被关掉。
- `infra.store.DataLifecycle` 给 `agentd.sqlite` 的每张表声明重置策略；新表没归类时重置回 500 `reset_schema_unclassified`。agentd 能重建的三个库（`activity`、`attention`、`timeline`）重置时直接删文件，`agentd.sqlite` 的每日备份和留下的损坏文件、保存中断留下的临时文件也删。有文件删不掉，或别的程序还在读 `agentd.sqlite`、`runs.sqlite`、`character-workspace.sqlite`，删掉的内容因此还留在 `-wal` 里时，返回 `reset_incomplete`。保留 `memory_settings`、`capture_budget` 和 `model_usage`，清空数据不会重置用户的暂停开关或绕过预算。

## 角色内核

`character_agent/` 承接角色主会话。普通对话直接由所选内核推理、调用工具和检查；用户明确指定的外部派活仍走自有会话。内置的 Pi（默认）、本机 Codex、本机 Claude Code 和经 ACP 接入的本机智能体共用同一组产品工具、任务和语义服务。原生内核不可用时明确失败。人格卡负责身份和口吻，当前工具与授权决定实际能力。

### 目录

- `services/`：产品领域服务（存储、后台任务、工作列表、工作区、问题、审批、记忆、知识、观察与简报、语义任务、设置、能力与身体）。引擎登录、语义任务、陪看和引擎设置这几处还用 `harness/`。
- `harness/`：各内核的配置、发现、隔离、传输和各引擎的客户端（含 Pi 的 Node 进程 `pi_runner.mjs`），只依赖 `services/`。
- `routes/`：本包的 HTTP 路由，用 `services/`、`harness/` 的引擎表和 `engine.py`。
- 根目录：`integration.py`、`engine.py`、`job_runner.py`、`runtime.py`、`run_tools.py`、`turn_context.py`、`presentation.py` 和 `pi-runtime/`，把上面三层接起来。

### 数据与执行边界

- `integration.py` 把当前角色卡、设定、记忆、历史、时段、提醒、行为观察、文件范围和桌面权限接入运行时。`engine.py` 选择 AI 引擎、给出它是否可用和登录状态，并打开它的会话；`job_runner.py` 运行、继续和恢复后台任务；任务和对话一样，每次开始时带上记忆，删掉其中一条会停下还没做完的任务。
- `runtime.py` 管理角色执行的生命周期、任务与检查点；Codex、Claude Code 和 ACP 智能体的命令行程序由 agentd 直接起，经标准输入输出说各自的协议，都在一个 asyncio 线程上（`harness/stdio.py`；一个引擎出错只结束它自己的会话）：`codex_client.py` 是 Codex 唯一的客户端，对话、智能体会话、登录和模型列表共用，`granted` 一处决定 Codex 的哪些请求出批准卡；`claude_runner.py` 的 `ClaudeCli` 同样由对话和智能体会话共用，她的工具由 agentd 在同一条管道里提供。对话和任务里，用户自己的 MCP 服务在 Codex 或 Claude Code 的一次调用中请求打开网页或只问一个是否时，出批准卡，允许后在浏览器里打开网页，打不开就回拒绝；要填表的由应用回拒绝，并告诉模型这是应用拒绝的、用户没看到。ACP 智能体经 `tool_bridge.py` 进程调用她的工具；Pi 跑在自己的 Node 进程 `pi_runner.mjs` 里，经 C8 帧（`pi_transport.py`）通信。agentd 无论怎么退出，这些程序连同它们起的进程都会结束：macOS 上由一个 `/bin/sh` 守护进程、Windows 上由作业对象负责。设了环境变量 `AGENTD_FRAME_LOG` 时，`harness/transport.py` 把 agentd 和引擎之间收发的每条消息追加到这个 JSONL 文件（`api_key`、`token` 等键的值和 Codex 回的整份用户配置换成 `[redacted]`，超过 262144 个字符的字符串截断；文件超过 64 MiB 时改名为 `.1` 再记新文件），写失败只丢这一条记录；只有开发控制台设它，安装版不设。
- `services/knowledge.py` 按来源与权限检索个人档案和历史知识。记忆、经历、聊天记录和定时任务按意思找：每次从存储读出字面命中的和最新的，含有查询里全部实义词的排最前，其余按意思最近的一句排；屏幕记录等其他来源按字面找。用户发来的每句话都和经历比一次，最接近的一段够近（`RECALLED_CLOSE`）就放进这一轮的材料；话里有「上次」「还记得」这类词时，不用那么近也放（`ASKED_SCORE`）。她自己开口时不放。向量由 `personal/meaning.py` 在本机算，只放在内存里。它的词表随应用发布；在检出里由开发控制台生成，也可以运行 `agent/.venv/bin/python3 -I tools/release/meaning_model.py`；没有词表时全部按字面找，话里有这类词才带经历，日志记一行。依赖带版本，读过的内容被删除、撤权或隐藏后，旧上下文失效。
- `services/workspace.py` 保管用户给的文件夹和拖进来的文件，以及每次 run 的输出目录。拖进来的单个文件只收 `READ_SUFFIXES` 列出的类型（UTF-8 文本、PDF、docx、xlsx、pptx 和图片）和没有后缀的文本，不收 `.env`；内核用自己的工具读它们，`document_read` 只读 PDF 和 Office 文件。`artifact_write` 只写进输出目录，拒绝目录逃逸、指到目录外的符号链接和覆盖不是它写的文件。run 成功后，内核用自己的工具写进这次 run 目录的文件（格式和大小不限，空文件、隐藏文件和符号链接除外）也记为产物，一次 run 的产物最多 100 个。内核报告用自己的工具写在别处的文件（它的子智能体在这一轮结束前写的也算）当时就按绝对路径记下（`harness/` 的 `files` 事件）：和其他文件一起列出，中途停下也在；没有上一版，不交给续接的 run。命令行生成的文件内核不报告：她的回答写到名字、这一轮里又在她的工作区或用户给的文件夹中改过的，同样记下。任务插件关着时也记。产物归属某次 run，记录校验结果；删掉话题时记录一起删，文件留着。
- `services/store.py` 保存独立的 Run、Event、Effect、Checkpoint。角色、产品历史、长期记忆和任务 ID 不属于任何厂商 transcript；厂商原生会话不跨内核迁移。
- 角色的最终回答复用现有文字、意图标记、语音、播放结算和历史管线；前台执行先检查结果，再交付回答。

### 内核选择与发现

- 在「设置 › AI 引擎」选内核、登录来源、模型和资料范围。没保存过设置时用 Pi；只有 Pi 不可用时才自动改用已登录的本机 Codex。保存过的选择在它的账号未登录时，改用同一账号下另一个已登录的方式（Codex 与 Pi 的 ChatGPT 连接之间，或应用内登录与 CLI 自身登录之间），不会改用按量计费的 API Key。
- Pi 随应用内置，打包版从 `--harness-site harness.pi=DIR` 找 `node/bin/node` 和 `pi-runtime/`；Codex 和 Claude Code 只用本机安装。
- ACP 内核驱动一个本机 ACP v1 agent（stdio）：`harness/acp_agents.py` 的 `LOCAL_COMMANDS` 列出认得的 agent 和各自的命令，只提供本机找得到命令的，不下载；选中的那个后来找不到时仍留在设置里，报 `acp_agent_missing`；agent 自己管登录和模型连接，Agentic Complex 的工具经 stdio MCP 提供给它。DeepSeek Harness 的会话、图片和过长的工具结果存在这次运行自己的目录里，运行结束就删（`harness/deepseek.py` 的 `keep_in`）。OpenCode 的会话只在内存里；用户登录了 OpenCode 控制台时例外，因为登录和会话在同一个数据库里（`harness/acp_agents.py` 的 `opencode_store`），这时会话会进用户的列表。其他 agent 可能按自己的方式留下会话。
- Codex 用 App Server stdio 适配器和产品 dynamic tools；本机登录由 Codex 自己管理，Agentic Complex 不复制 token。用户的 Codex 配置用了不需要 OpenAI 登录的模型服务时，不登录也算可用（`auth_method` 为 `own_provider`），但不会自动改用它。模型选「引擎默认」时用用户 Codex 配置里的型号，没配才用 Codex 列出的默认型号；引擎自有工具关着的会话里，型号不在随 Codex 附带的目录中也用列出的默认型号，用户自己的模型服务除外。
- 自动发现只查已知 CLI 入口，或用户明确选的可执行文件。版本号只作诊断；启动时核对 SDK 接口、隔离选项、有效配置和实际工具，缺少本轮必需的能力时返回具体错误，不放宽工具边界。
- 发现结果存在文件里，读取时立即返回；超过 10 分钟，或可执行文件的真实路径、inode、大小、修改时间变了，就在后台重新检测。登录状态 30 秒内不重复查询。
- 引擎自有工具关着的 Codex 会话禁用内置执行工具、全局 MCP、扩展和 Skills，审批只交给用户，并复核有效配置与工具目录；`project_doc_max_bytes` 设为 0，不读项目文件夹里的 `AGENTS.md`；这个设置不管 Codex 全局的 `AGENTS.md`，所以会话用 `isolatedDynamicTools` 开，也不带它。从缓存的线程接着发的调用（`codex_prefix.py`）不能这样开，仍带着它。引擎自有工具开着时沿用用户的 Codex 配置，沙箱、审批策略和审查方除外，它们照 `approval_mode`；聊天（`awaits_agents` 为假）里再用她的说明换掉 Codex 自带的，并关掉 Codex 的记忆，任务两样都留着。
- 引擎自有工具开着的 Claude Code 会话只读用户级设置（`--setting-sources user`），不读项目设置：其中的 hook 会不出卡片就运行。聊天不读用户的 `CLAUDE.md`，也不带只用来写代码的几个工具（`claude_runner.py` 的 `CHAT_ENV`、`CODING_TOOLS`）；任务都带。用户选了文件或文件夹的任务，提示词里点名工作区和那些文件夹里的 `CLAUDE.md`，由模型自己先读；不用 `--add-dir`，否则那里的 `.env` 不出卡片就会被读走。`web_access` 只有 `off` 会关掉它的联网工具。它提交计划（`ExitPlanMode`）时，`ask` 档出一张批准卡，其他档直接通过。它的步骤清单（`TodoWrite`、`TaskCreate`、`TaskUpdate`）就是这一轮的计划。
- 发给 Claude Code 的每条消息都带 uuid，CLI 的输出写明在说哪几条；后台命令或子智能体结束后 CLI 自己开的一轮不带（`claude_runner.py` 的 `Turns`）。对话里，一轮在写着它那条消息的结果到时结束，不等后台的事。CLI 自己那一轮说的话以 `own_turn` 事件送来，由 `daemon/announce.py` 的 `_tell_own_turns` 写成她的一句话，在同一个对话里只说一次，时机和报告结果一样。CLI 在这样的一轮中间读到用户的话时，之前的字归这句话，之后的字是回答。这样的一轮、或还在干活的子智能体请求批准时，卡片记在它接着的那一轮名下。还没说的话也存在那一轮的记录里，重启后接着说；用户收回会话知道的内容时一起丢掉。有子智能体在干活的引擎，空闲时不结束。回复之后用户再停止（`stop_beside`）时打断 CLI：子智能体随之结束，留着运行的服务不停。改了设置就开新会话，子智能体还在做的旧会话留到做完（`SessionKeeper.left`）；用户收回它知道的内容、文件夹或联网时，它立刻结束。
- 引擎收回批准请求时（Claude Code 的 `control_cancel_request`），卡片随之关掉。
- Codex、Claude Code 和 ACP 智能体启动最多等 120 秒（`harness/transport.py` 的 `STARTUP_TIMEOUT`）。
- 引擎继承用户的环境变量。`AGENTD_ADDED_ENV` 列出外壳只为 agentd 加的变量，引擎拿不到；用户没设 `LANG` 时才补 `en_US.UTF-8`；用用户自己的登录时不改遥测变量。应用内登录用应用自己的 `CODEX_HOME` 或 `CLAUDE_CONFIG_DIR`。Codex 用 API Key 时也用独立的 `CODEX_HOME`。Claude Code 用 Anthropic API Key 时通过 `--settings` 指定取密钥的命令和服务地址，开启引擎自有工具的会话仍读取用户级设置和 MCP。

### 工具、MCP、Skills 与问题

`services/interactions.py` 管理持久问题：她提问就结束这一轮，问题的文字留在对话里；在卡片上的回答作为下一句话开始新的一轮，她正忙就等她空下来；她接不下去时，问题带着填好的回答和原因回来，由用户点「继续」。用户在对话里打的字或说的话是普通的一句：这一轮的材料里列着等回答的事、她的问题和选项，算回答时模型用 `work_manage` 转过去，卡片收起，有任务的在后台接着做，没有任务的当场接着说；不算回答时，问题和它的任务照样等着。她还没开始看就被下一句顶掉或失败的话，和下一句一起交给模型。`services/approvals.py` 把她自己工作的审批交给同一个 `ApprovalBroker`，一件待批的事一张卡；停下那一轮、那件任务或删掉对话，卡就撤回。内核在对话里用自己的工具、MCP 服务和 Skills；Pi 只在「派发任务与定时任务」（`personal_agent`）开着时这样，并读用户自己的 Pi 配置（见 `pi-runtime/RUNTIME.md`），关着时 Pi 的对话回合只带产品工具，对话也不收文件。agentd 不另设 MCP 或 Skills 网关。工具授权见[工具网关](tool-gateway.md)。

### 任务、取消与续接

- 普通聊天不算一件活，写第一个文件或动桌面时才算。对话没选文件夹时，`artifact_write` 写进应用自己的文件夹，`document_read` 先在用户给过这个对话、没有收回的文件和文件夹里找，后给的先找；别处的文件按绝对路径读，走引擎自己读文件时的同一个审批（`ask_engine_approval`），放密钥和密码的位置不读。读不完时返回 `next_offset`，带着它接着读。拖进来的文件和文件夹留到用户收回，或删掉最后一个用过它的对话；`history_retention` 设成 7 天或 30 天时，只在聊天里用过的，在最后用过它的那一轮过期后也收回；交给过后台任务的不过期，任务做完了也一样，因为它还能接着做。定时任务和没做完的任务还要用的留着；没有 run 或这类任务用到的不列在授权访问目录里。Codex 生成的图片放在它自己的文件夹里，复制一份到这个 run 的文件夹。没有出错就结束的任务是 `succeeded`，不等用户确认；用户点名要的文件（`work_start` 的 `files`；`work_manage` 的 `send` 带 `files` 时以它为准）没找到时，回复开头写明是哪一个，任务照样算做完；桌面动作没有确认到结果时是 `failed`。引擎写在任何位置的同名文件都算，用户给的文件夹里任务开始后有改动的也算，放在哪一层都行。做完的任务也能带一句补充说明接着做，得到新的 run；前几个 run 已写出的文件算写过。交给 Claude Code、Codex 的任务，补充说明发回它的会话，任务回到 `running`，结束时再汇报一次。
- 切换内核会取消前台执行、作废旧的内部语义任务并关闭旧主会话；已经开始的后台任务固定原内核继续跑。
- 一个对话的各轮共用一个引擎会话（`runtime.py` 的 `SessionKeeper`）。停止、打断她正在说的回复、旁路回答、请求失败、她提问和用户回答、下一句没有再附上文件、回复语言或她的声音变化之后，会话都接着用；语言和声音的变化由下一轮告诉它。为了保住会话，停止的 run 会读到引擎给出的结尾，最多 3 秒；停止还会结束 Claude Code 和 Codex 在后台运行的命令，并丢掉送进这个 run、引擎还没读到的话。这些情况下，下一轮起新会话：会话读过的东西或作为历史拿到的对话被删除或不再允许读，会话读过用户的编程会话、之后开始免打扰或多排除了应用（旧会话手上的活做完、结果照常告诉用户，只是不再接新话），用户收回了给过它的文件夹或文件，换了对话，角色、工具、发送前的遮蔽开关或系统提示的其他部分变了，引擎已经结束，或者同样的失败在这个会话里还会再来（内容太长、请求被拒绝、登录过期，或连续两次原因不明的失败）。每一轮都给出完整材料，因为引擎可能已经把以前给的概括掉了。
- 引擎进程空闲 15 分钟（`harness/transport.py` 的 `IDLE_SECONDS`）后结束。下一句启动新进程，历史重新送给它。「AI 对话」开启、有角色且她没有隐藏时，agentd 启动或 AI 设置变化可触发预热。启动时先等桌面外壳报来她是显示还是隐藏，最多等 30 秒。打开可输入的对话页、回到该页或打字时，页面会请求 `POST /chat/prewarm`；她隐藏时只有打字才请求，外部程序回答的话题里不请求。预热把现在打一句话会用的系统说明（含她记住的用户信息）和工具交给引擎；到发送时两样都没变，这一句就直接用它，变了就重开一个。引擎已在运行时会重新计时。快速输入等桌面报告她显示着、「AI 对话」已开启、没有外部程序在回答，语音输入在开始录音时检查这个开关。关闭后，听写仍能把文字填回输入框，直接请求预热会收到 409 `plugin_off`。
- 前台忙时用户打字或说的话由旁路会话回答，它除了查阅还能设提醒、管专注、开始或停下每日任务、开牌局、记下记忆，设了搜索服务时还能联网搜索；前台这一轮用了第一个工具后才为它备一个引擎进程，这一轮结束就关；用户接着说下一句时，已经开口的旁路回答被截断，还没开口的照常做完（按键说话打断的只出文字）；用户的话，连同一起发来的文件路径和引用，先送进前台那一轮（`PersonalAgentRuntime.steer`），前台模型在当前工具调用之后看到它（Claude 只在工具执行中接受），由它决定接着做、改还是停；那一轮可以读这些文件。旁路回答的提示词写明这句话是已经送到，还是等这一步做完才读。引擎没收下的话留在那一轮（`_Run.words`）：它的下一个工具开始时再送一次；引擎从不接受插话时（ACP），附在下一个桌面工具结果后面（字段 `user_said`）；这一轮做完还有剩下的，就在同一个会话里合成一条后续提示词（`_Run.late`），然后这一轮才算结束。模型认为这些话不影响手上的事就回空，第一次的回复保留；第一次的回复不等这条后续就念完；后续请求失败时，第一次的回复和成果也保留，回复后面加一句说明这些话没处理完（`WORDS_LEFT`）；用户停下的、失败的和等用户回答的一轮没有后续。她正等用户点一步（`desktop_wait_user`）时，用户一说话就以 `user_spoke` 结束等待。临时对话不送。
- 从任务卡继续时，同一个任务 ID 得到新的 run ID；新内核读产品检查点，经 `artifact_read_previous` 读旧成果。知识依赖、角色或范围变了时拒绝续接；读过的屏幕内容只是满 24 小时到期的，照常续接，除非之后排除过应用或关过共享开关。上一轮有没确认到结果的桌面动作时照常续接：账本把它记为已知会，提示里写明那一步可能已经做过，要先看屏幕；桌面动作从不自动重放。
- 主动问候走所选内核，开放知识读取；礼物轮另外可以请求朝向和读回执，没有文件、桌面、记忆或后台工作权限。临时对话不开放写文件和桌面动作，不写长期历史。
- 以后的事是一张表（`agentd.sqlite` 的 `timed`，`personal/timed.py`）：每一项到时提醒用户（`does` 为 `tell`）或由她去做（`work`，要「派发任务与定时任务」开着），时间是一个时刻、一个钟点加星期几，或一件事（会话结束、审批等了几分钟）。角色用 `timed` 一个工具新建、列出、修改、推迟、完成、暂停、继续、立即运行和删除，马上生效，不出卡；删除时返回原来的内容，可以再建。`daemon/timed_work.py` 每秒看一次有没有到时的：提醒晚于 10 分钟算错过，她做的事晚于 6 小时或功能关着时这次不做，原因记在 `last_error`；开始做和改表在同一次提交里，不会做两遍。钟点跟着系统时区走。只在应用运行时生效。
- `focus_start`、`focus_extend`、`focus_skip_break`、`focus_status`、`focus_stop` 按用户原话开始、加时、跳过休息、查看、结束专注（「陪我专注 25 分钟」「专注 25 分钟休息 5 分钟来 4 轮」）：一轮进行时只放行紧急通知，结束时她建议休息并给出只含计数的小结；不到一分钟就停的一轮只说刚开始就停了。`character/focus.py` 只存正在进行的一轮或一次休息，下一段由它推出：到点进入下一段，一次跨过几段（电脑睡眠、应用没开）时只落到现在该在的那一段，不说话。一段结束的那一句如果要等（用户在说话、她在打牌），说的时候由 `recap()` 现算还剩几分钟；这时已经换到别的段，或用户跳过、结束、重新开始了，就不说。读取和改动前都先走完到点的段。休息时闸门的 `focus` 是关的，计数也停。休息结束的那一句和提醒同级（`TIMED`），用户离开电脑也说。状态列的秒表用 `POST /focus/extend` 加时。只在 `light_ai` 开着时提供，她自己开口的轮次不提供；`light_ai` 关着时，存着的那一段留在磁盘上，不计时、不说话，也不压下别的通知。
- `game_dailies` 开始、查看、停下两个游戏的每日任务，只在同名插件开着时提供。`server.dailies` 按游戏各放一个 `play/dailies.py` 的 `Game`，各有自己的设置、运行和线程，互不等待；`/dailies` 读和改设置，`/dailies/run` 开始、停下和读进度，读进度不启动任何程序。每个游戏在 `agentd.sqlite` 的设置里占一行 JSON：用户的选择、正在跟的那一次、上次的结果。进度只在内存里。插件关着时没有线程、进程，也没有请求。测试用的是 `tests/fakes/` 里的 `fake_maaend.py` 和 `fake_maa_cli.py`。
  - 终末地（`play/maaend.py`）：用用户选的配置名打开 MaaEnd（`--autostart --instance <名字> --quit-after-run`），在它的本机端口（默认 12701，被占时往后最多 9 个）上按 `/api/interface` 认出它，每秒读一次 `/api/maa/state`。它不看进程号和退出码：Windows 上 MaaEnd 提权时会换一个进程，退出码总是 0。结果取自 MaaEnd 的历史文件里开始前没有的那一条，因为它跑完就退出，接口也随之消失；断开 30 秒又没有新的一条，就说不知道。停止只发给这一份配置，它确认后才算停下。只留下配置名、任务名和每项的结果，手机号和日志不读出。MaaEnd 是用户自己的窗口，agentd 退出后它继续跑；agentd 重启后只说「跟丢了」，不会重新开始。
  - 明日方舟（`play/maa_cli.py`）：`maa dir config`、`maa list`、`maa dir library` 问出配置文件夹、用户的清单和有没有 MaaCore；跑的时候沿用开始前问到的，换了程序才再问，结束后重新问。开始前把标准清单和连接配置写到状态目录的 `dailies/`，用 `maa run <清单> --batch --dry-run` 按顺序取每项的名字，它失败就不开始；再去掉 `--dry-run` 运行。MaaCore 对每一项都按顺序报 `<类型> Start` 和怎么结束，agentd 照顺序推进；结束时的 `Summary` 有就以它为准，被停或崩溃时没有。有以 `Failed to connect` 开头的一行，就是没连上游戏：agentd 马上结束它，因为 maa-cli 这时仍会开始第一项，然后崩溃（Windows）或一项一项失败好几分钟（macOS）。其他行可能有手机号和地址，不存、不记日志。停是结束整个进程组，进程没了才算停下；关掉插件、agentd 退出或崩溃时它也一起结束，下次启动时说明。
- `game_dailies_setup` 看和改每日任务的内容。两个工具在平常对话里都是用到时才加载，插件关着时完全不提供。
  - 终末地（`play/maaend_setup.py`）：任务、选项和可选值的名字与说明都现读 MaaEnd 自带的 `interface.json` 和它导入的文件，代码里一个都不写，所以 MaaEnd 更新后不用跟着改。只读和改用户选的那份配置；MaaEnd 开着时不改，因为它会用自己的内容盖掉。用户填写的内容（账号、好友名、路径）不读出，只有默认值是数字的那种才读和改。
  - 明日方舟（`play/maa_cli.py`）：能改标准日常做哪些和关卡；用户自己写的清单只能看。

### 后台任务

- 稳定的 `job_id` 标识工作，每次续接建新的 `run_id`。异步结果按 `expected_run_id` 比较后提交，旧执行不能覆盖新执行。
- 前台一轮、四个后台执行槽和一个安静语义槽分开管理；等用户批准的后台任务把槽让给下一件；用户正等着的小模型问题不占这个槽，也不排队。普通聊天取消不取消其他工作；撤权和关闭走统一的失效处理。
- 后台任务的提示先给对话模型写的分工（`background_assignment`），后面是用户的原话；两者不同时以用户的话为准。后台不能递归扇出，不能扩大原范围。
- 对话用两个工具管她手上的活（`services/work.py`）：`work_start` 交出一件，由她自己在后台做，或由用户的 Claude Code、Codex 做（`engine`）；`work_manage` 读、送一句话、停。每轮的材料里列出最近的活和 `work_id`；没给 `work_id` 时，只有一件可能才动，否则返回候选让她问用户。
- 每件活只存一处：后台任务是 `agentd.sqlite` 的一行 `personal_jobs`，结果和说过的时间（`told_at`）在它的 `result` 里，打开过的文件（`opened`）记在写出它的那个 run 的结果里；对话里写文件或动桌面的一轮只存在 `runs.sqlite`，标题取自检查点的 `goal`，状态和打开过的文件取自运行的结果，同一件的几轮 `task_id` 相同；Claude Code 和 Codex 做的也是后台任务，`payload` 里多 `engine`、`folder` 和用户允许的 `mode`；做它的会话在 `own_sessions`，`origin` 是 `job_id`。`tasks` 和 `personal_deliveries` 是旧版本留下的对话里的活，只读、清理，不再新增；旧版本记在 `tasks` 里的 Claude Code、Codex 任务在启动时改成后台任务（`make_coding_tasks_jobs`）。由后台任务接着做的一轮，任务的 `job_id` 由那一轮的 `run_id` 算出，列表据此只列任务。
- 任务页的接口是 `/work`，和这两个工具共用 `services/work_list.py`。`GET /work` 把后台任务（Claude Code 和 Codex 做的也在内）、对话里写文件或动桌面的一轮、用户自己开的会话（和对话已删、只剩会话的 Claude Code 或 Codex 任务）排成一个列表，只有六种状态：`queued`、`running`、`waiting`、`done`、`failed`、`stopped`；没结束的在前，每页只为这一页的行读运行和文件。`GET /work/:id/steps` 给步骤和失败原因；`POST /work` 新建后台任务；`POST /work/:id/send` 送一句话：对话里的任务还在做时，话进那一轮，否则由一件新的后台任务接着做，回答里的 `id` 就是它；`POST /work/:id/stop` 停止任何一种；`POST /work/:id/opened` 记下打开过的文件。只开「智能体会话」时，它只有用户自己开的会话，不能新建。
- 收回原话后，列表不再给标题、结果和文件（`withdrawn`）；撤销文件夹后不再给结果和文件，标题留着。用户隐藏的会话不给文件夹和它说的话。
- `work` 事件（`id`、`state`、`run_id`、`conversation_id`）在状态变化或删除时发，删除后 `state` 为 null；一次可能动到很多件时（收回原话、删对话、撤销文件夹）只发一个，四项都是 null，听的人重读列表；结束那一次在结果存好之后才发。桌面的完成卡（`daemon/stack_view.py`）也听它，从同一个列表取刚结束的活。
- `GET /conversations/:id/turns` 的一轮写过文件时带 `files`；汇报后台任务的那一轮带那件任务写的文件。Claude Code 和 Codex 的任务没有文件清单。
- 送话：正在做的由 `steer` 并进当前这一轮；引擎不收，或这一轮没读到就结束，做完后带着这句再跑一轮，跑完才算完成。Claude Code、Codex 会话也一样，用户自己开的也在内（`SessionManager.steer`）：Codex 用 `turn/steer`，Claude Code 只在有工具在跑、而且它的版本能在停下时收回排队的话时收；没收的，任务在这一轮之后接着做，用户自己开的会话回 `session_busy`。这一轮被停下时，两个引擎都会丢掉并进去、还没读到的话：任务接着做时再带上；用户自己开的会话一直留着，到引擎说读到了为止（`SessionManager.read`），发用户下一句话时放在前面，agentd 重启后也在；`/compact` 这类 Claude Code 命令单独发，留着的话等再下一句。没送出的话都存在它的任务里，和说它的那一轮一起删；已经做完、只为这句话再跑的任务就仍是做完，结果照旧。等用户回答的，这句就是答案；完成、失败、停下的，带着这句接着做。批准卡只能由用户点。
- 文件夹第一次用时出一张卡，允许后记在工作区授权里（`WorkspaceService.allow_folder`），连同「只看」还是「可以改」；之后同一文件夹和它里面的文件夹直接开始，直到用户在功能页撤销。撤销时中断在里面做、靠的就是这份授权的 Claude Code、Codex 会话，里层文件夹另有授权的接着做；会话每一轮开始前都再查一次授权，没有就不送（`scope_revoked`）。只批准那一件活的，那件活可以做完。
- Claude Code、Codex 的任务由 `JobRunner.hand_over` 建立：文件夹还没允许时停在 `waiting_user`，出一张派活卡，用户允许才排队；卡片没点时，应用重启或功能再打开后重新出。它由单独的一个执行线程开工，只负责把话送进会话，不占她自己的执行槽；会话这一轮结束时 `coding_turn_ended` 写下结果。
- 关掉 `personal_agent` 时先停任务的协调器，再停会话和后台任务、撤派活卡；开始一件活的每个入口都读 `takes_work`，关着就回 `plugin_off`。再打开时，因此暂停的接着做。
- 她交出去的活（后台任务、定时任务、Claude Code 和 Codex 的任务）完成、失败或被应用重启打断后，由 `daemon/announce.py` 的 `_tell_work` 告诉用户：每次结束只说一次（记在 `JobStore.told`），用她自己的话写进那件活所在的对话。静音、免打扰、开会和隐藏只决定出不出声；免打扰、开会和隐藏时 `line` 事件带 `quiet`，桌面不出气泡。她或用户在说话、她在跳舞或打牌时先等着；用户离开、锁屏、电脑睡眠，或全屏看视频、玩游戏时，等他回来或看完再写、再说（`Moment.waits`）。没有模型可用、或没允许把会话内容给模型、或用户隐藏了那个会话时，写一句固定的话。那个角色已经换下时，这句只写进她的对话，不由现在的角色说。
- 屏幕协作交出去的活挂在当前话题上，做完在那里汇报。

### 每日和每周简报

- `services/worklog.py` 一次模型调用写一天：材料是当天的十分钟小结、智能体会话小结、对话事项和她自己在后台做的任务；每周简报由那一周的每日简报写成。没有材料时不调用模型。简报存在 `day_summaries`，包含一句概括、各项目进展、未完成的事和下一步建议；同一份也是聊天里的工作记忆：今天各项目的进展和没做完的事，今天还没有时用最近 7 天里最后一份。
- 每段智能体会话有一份会话小结（`session_summaries`）。给模型的只有每个会话在这一段里最后的回答和最后一次测试的结果；没有回答的一段不调用模型，只记用户的话。`GET /memory/projects` 按项目列出每天的进展、会话数和最后一段会话留下的下一步，`GET /memory/sessions` 按 `day` 或 `project` 列会话。
- 从系统时区的设定时刻（默认 09:00）起写前一天，最多补前 7 天；当天还有十分钟小结没写完时先等它，每周简报在那一周的每日简报都写完后写。被每日上限挡住的简报，上限允许后就写。失败后隔 10 分钟再试，共 3 次；内核用不了的那几次不算。某一天单独失败 3 次、每两次之间内核都答过别的调用时，每周简报不再等它，这一天照常再试。模型看到当天的每份小结、每段会话和每件对话事项；合起来太长时，把最长的几份截到同一长度。当天的小结随新材料更新，每天最多 6 次，不出现在简报列表里。
- 每份简报记下来源和所用权限：删除来源、撤回权限或排除窗口时，简报和含它的每周简报一起删；来源只是改动时保留。用户点「不再显示」的只留一行空记录，不再重写。简报最多保留 30 天。暂停自动记忆时照常写。

### 记忆与生成日志

- 主会话用 `memory_propose` 添加、改正或忘掉一条事实，不弹审批卡；逐字证据和当前版本由产品核验，什么时候改、什么时候删由模型按工具说明判断。自动提炼、十分钟小结、图片理解和她主动说的话都经 `SemanticService` 跑在所选内核上，不回退到独立模型 API。每种工作给出它答案的 JSON Schema：Claude Code（`--json-schema`）和 Codex（`outputSchema`）自己按它输出，其他内核把它写进提示；格式不对时只重来一次。限制它们用量的只有用户设的每日上限和每种后台工作每天的份额。
- 用 Codex 时，`models/usage.py` 里标了 `warms` 的几种工作，以及她对点击、送礼的回应，开头的系统说明都留在服务商的缓存里（`harness/codex_prefix.py`）。第一次调用后，再单独发一次系统说明。之后 30 分钟内，每次调用都从这条线程的副本接着发；副本放在这次运行自己的目录里，随运行删除，所以材料不会带到下一次调用，也不会进用户的 Codex 会话。没成功时 30 分钟内不再试，各次调用照常新开线程。用户自己的 Codex 配置里指定的服务商不发这次调用。
- 用 Pi 时，模型和系统说明都相同的会话用同一个会话号，Pi 把它当作 OpenAI 的缓存键发出。用 OpenAI API Key 且模型支持缓存标记时，`pi_runner.mjs` 还在系统说明末尾加上标记，别的会话也能从缓存读到它。ChatGPT 登录不接受标记，所以不加。
- 有的服务把模型的思考留在正文里。用 Pi 时，一次模型调用的正文以 `<think>` 开头，`pi_runner.mjs` 就去掉到 `</think>` 为止的部分；没有闭合时整段都不给。句子中间的标签和没有标签的思考照原样留下。
- `models/usage.py` 的 `AWAY` 列出内核用不了的各种失败：额度用完、断网、繁忙、没登录、没安装。出现其中一种后，`SemanticService` 先停 1 分钟不发自动的工作，之后每次加倍，最长 30 分钟。答出一次、`Engine.mended()` 或换了后台内核，等待就结束。`UNSURE` 里的几种（没按时答、服务方没说明的错误、内核退出）可能只是某一份材料引起的。那一份（一段小结、一份报告、逐批的一遍或每天的一遍）只在头一次这样失败时让其他的一起等；再失败时只加长它自己的等待。十分钟小结和会话小结先发没失败过的，所以只要还有这样的，内核用不了时每次等待只花一次调用。用户自己要的不等。这样失败的调用不占每天的份额，也不会因此放弃任何一段小结、一条消息或一份报告。材料本身的失败（太长、被拒答、答案到长度上限被截断、给不出可用的 JSON）试完次数就结束那一份。
- 一次提示里的材料最多占后台模型上次报告的上下文窗口的一半（`SemanticService.chars`），按一个字一个 token 算。
- 聊天时，引文在用户当前这句话里的事实成为用户断言；每天提炼时，整条就是用户原话的才是。其余标为推断，聊天时事实里有引文和被改正的用户断言都没写到的电话、邮箱这类内容时也标为推断；改正称呼不变它的来源；两种都直接生效。用户断言和用户确认过的事实给她看时只遮密钥和写明的密码，推断还遮电话、邮箱、卡号和证件号。事实和引文（`quote:<日期>:<原文>`，遮蔽过，至多 200 字）存在一起；引文对不上这句话、事实改过、那一轮随对话或全部历史删掉时，只留日期。改正或删除只动这一条事实，不动引用过它的回复、任务和报告；删除时，读过它、还在做或等着回答的任务会停下，再接着做时不带它；她自己写好、还没说出口的话丢掉重写。用户说过不要记或要忘掉的内容，两遍提炼都交给模型，由提示要求它略过。白天逐批的一遍只写事项，不写记忆。答案里没有引用到所给来源的项目只丢它自己。称呼由 `memory_propose` 的 `name` 记下，引文必须是当前这句话里含有称呼的原文。
- 每天 04:00 后，`MemoryPipeline.run_day` 把前一个自然日的十分钟小结、与当前角色的文字和语音对话、用户在她的任务里写的话连同已有记忆交给模型，一次提炼值得记住的用户信息，并从小结里挑出一两件写成事项：只说过或看到一次也可以记，记下的直接生效。每条记忆记下它所依据的事项、权限和窗口，遗忘该事项、撤回权限或排除窗口时一并删除。和下一句一起回答的那句话单独算一轮。一天的材料太长、一次放不下时，放不下的那一轮先省去她的回复；还放不下的就不给，先省小结。每一天只读一次，等当天最后一段十分钟小结写完再读，并从上一天读到的地方接着读，换了时区也一样；应用没运行而漏掉的日子会补读，最多往前 7 天。事实的时间按用户说它的时候算，在档案里改过的按改的时候算，旧的不会盖掉新的。除称呼和生日外，用户归在别的类别下的同一条事实不再记一遍。
- `MemoryPipeline.commit` 在持有记忆锁的同一事务里提交事项、事实和来源游标；材料已清除或失效时全部回滚。

### 连续观察

`services/observation.py` 存下截图，按编号读出和搜索截图、窗口文字、输入的文字、智能体会话的步骤和十分钟小结，并保管任务。十分钟小结从中读图，并更新任务（见[窗口内容与上传预算](#窗口内容与上传预算)）。主会话在开关允许读屏时有 `observation_changes`、`observation_image`，正文用 `knowledge_read` 读；前台窗口的文字给前 3000 字，截断时写明存着全文的 `rec-<id>`。

### 新内核适配器

适配器实现 `stream(prompt, system_prompt, history, cancelled, run_id, tool_handler)`，返回事件 `ready`、`text_delta`、`tool_started`、`tool_finished`、`result`、`error`，并实现 `interrupt`、`recheck`、`close`。引擎没有输出时，`stream` 每半秒才问一次 `cancelled`：要马上停下这一轮，调 `interrupt`；要它马上再问一次 `cancelled`，调 `recheck`。`tool_started` 用 `args` 字段，`tool_finished` 用 `result`，两者保留真实的 `tool_call_id`，随 `tool_handler(name, args, tool_call_id=…, run_id=…)` 交给产品服务。停止的 run 也以 `result` 结尾；没有它就离开的流会关掉会话。取消不能阻塞在等用户授权的工具锁上；迟到的工具写入按 run 和代际再检查。自有会话的恢复机制不能是产品记忆的唯一副本。

新增适配器还要写明：模型和 provider 范围、入口版本、鉴权来源、工具限制能否验证、取消协议、能否限制费用、打包依赖与许可。

### 限制

- `artifact_write` 只写至多 1 MiB 的 UTF-8 文本（文档、数据、配置、日志、源代码和脚本），不写 `.env` 和后缀在 `services/workspace.py` 的 `BINARY_SUFFIXES` 里的文件；Office 文件和图片只能由内核用自己的工具写。
- 图片随一次运行的提示交给收图的内核（`query` 的 `images`；ACP 看 `promptCapabilities.image`，Pi 看模型的输入类型，Codex 看 `model/list` 里的 `inputModalities`，没列出的模型算收图）。内部图片理解遇到不收图的内核时，经本轮授权的 `observation_image` 交出；运行记录不留图片内容。
- 产品桌面工具是自有的文字与 AX 桥，不是 Claude 或 Codex 的 Computer Use，见[工具网关](tool-gateway.md)。
- 一次运行的美元上限（`max_budget_usd`）只有 Pi 会执行；Codex、Claude Code 和 ACP 智能体没有这个上限。

## Pi 内核

Pi 内核用固定版本的 `@earendil-works/pi-coding-agent`（版本见 `character_agent/pi-runtime/package.json`），最低 Node 22.19.0。安装和打包方式、隔离方式和预算规则写在 [`pi-runtime/RUNTIME.md`](../../agent/agentd/character_agent/pi-runtime/RUNTIME.md)，这份文件随每次安装复制进运行时目录。

源码模式下安装运行时：

```sh
python3 agent/agentd/character_agent/harness/pi_install_runtime.py \
  --destination .local/pi-runtime --npm /absolute/path/to/npm --platform darwin-arm64
```

`dist/index.js` 只导出 `pi_runner.mjs` 用到的名字；新用到 Pi 的哪个名字，就加进 `pi_install_runtime.py` 的 `EXPORTS`，再重装运行时。Pi 的命令行、交互界面和 TypeScript 扩展文件的载入不在包里。

发行版把独立的 Node 发行包和从锁定的 npm 依赖树用 esbuild 打好的 Pi 装进 `harness.pi` 组件（`node/bin/node`、`pi-runtime/node_modules/@earendil-works/pi-coding-agent/dist/`，第三方许可合并在 `pi-runtime/THIRD-PARTY-LICENSES.txt`），Pi 的 grep 和 find 工具运行的 `rg` 和 `fd` 在 `pi-runtime/bin/`，排在用户 PATH 的后面；发行打包要锁定 Node 的版本和归档 SHA256，保留 Node 原有的 LICENSE，并检查它的动态库。显式给了运行时根目录时，解析器不回退到开发路径。Claude 和 Codex 用用户本机安装的 CLI。

## 测试

在仓库根目录：

```sh
export AGENTD_DEV_CATALOG="$PWD/agent/agentd/tests/fixtures/characters/current.json"
agent/.venv/bin/python -I -m unittest discover -s agent/agentd/tests -p 'test_*.py'
```

`AGENTD_DEV_CATALOG` 指向合成的测试角色库（占位人设，不是游戏内容）。各角色的源文件树在 `agent/agentd/tests/fixtures/characters/sources/<id>/`，`packages/<id>/<version>.acchar` 由它们生成并提交，不要手改。测试支持模块 `agent/agentd/tests/support.py` 导入时按 `current.json` 重新打包（有变化才写）；改了源文件后跑一次测试，再提交重新生成的 `.acchar`。
