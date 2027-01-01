# 排障

[English](troubleshooting.en.md) · [文档索引](README.md)

app 里的每条失败都带一个稳定的错误码。界面显示这个码对应的原因和下一步；本页先说日志在哪、怎么读，再按组件列排障步骤，最后是全部错误码的表。错误码的来源是 `protocol/errors/errors.json`，各层怎么传见 [protocol/errors/README.md](../protocol/errors/README.md)。

## 日志在哪

下文的**应用数据目录**是外壳的支持目录：

| 平台 | 应用数据目录 | 后台服务状态目录 | 页面日志目录 |
|---|---|---|---|
| macOS | `~/Library/Application Support/local.agenticcomplex.companion` | `~/Library/Application Support/AgenticComplex/agentd` | `~/Library/Logs/AgenticComplex` |
| Windows | `%APPDATA%\local.agenticcomplex.companion` | `%LOCALAPPDATA%\Agentic Complex\agentd` | `%LOCALAPPDATA%\Agentic Complex\Logs` |

config.json 在应用数据目录里；它的 `support_dir`、`agentd_state_dir` 可以把前两个目录换到别处，换了 `support_dir` 时页面日志改在 `<应用数据目录>/logs`。开发控制台用的是另一套目录，见[开发](development.md#开发运行dev-console)。

`<应用数据目录>/logs/` 里：

| 文件 | 写入方 | 内容 |
|---|---|---|
| `companion.log` | 外壳 | 外壳的运行日志：子进程启停、与角色画面的连接、桥接 op；角色每显示满 5 分钟写一行 `frames`：帧率、每帧用时和 GPU 用时 |
| `agentd.log` | 后台服务 | 后台服务的标准输出和标准错误 |
| `avatar.log` | 角色画面 | 角色画面的输出；非 0 退出前最后一行是 `error: <码>: <详情>` |
| `helper.log` | 系统助手 | 平台 helper 的标准错误 |
| `services.log` | 外壳 | 外置服务（语音、动作、动捕、模型接口）的本机命令 |
| `error.jsonl` | 外壳 | 外壳见到的每条错误，一行一条，格式见下 |
| `agentd-error.jsonl` | 后台服务 | 后台服务见到的每条错误，格式同上 |
| `crashes/` | 外壳 | 外壳和它的画面进程崩溃时的转储（`.dmp`），只留最新 3 份，不会上传；里面有崩溃时的部分内存，发出去之前要想清楚 |

页面日志目录里是 `ui.log`（网页面板的日志）。后台服务状态目录里有 `agentd.sqlite`（对话、记忆、提醒）、它的每日备份 `agentd.backup.sqlite` 和 `activity.sqlite`（追踪事件、屏幕记录），本机语音引擎的输出在 `gsv_cpp/logs/server.out` 和 `gsv_cpp/logs/sidecar.out`，Breeze 的在 `breeze_cpp/logs/server.out`。`<应用数据目录>/logs/` 里的日志超过 20 MiB 时改名为 `<文件名>.1`（替换上一份），再从新文件记起；`ui.log` 的上限是 1 MiB；语音引擎的输出超过 1 MiB 时，在引擎下次启动时清空。

打开 **设置 › 关于 › 开发者模式** 后，「诊断」页的「日志」标签能直接看这些文件。

## 错误记录的格式

`error.jsonl` 和 `agentd-error.jsonl` 每行一个 JSON 对象：

```json
{"t":"2026-01-01T08:00:00.000Z","component":"agentd","code":"timeout","message":"background turn failed: TimeoutError","turn_id":"…","trace_id":"…","count":1}
```

| 字段 | 说明 |
|---|---|
| `t` | UTC 时间，ISO 8601，到毫秒 |
| `component` | 写入的部分。`error.jsonl`：`shell`、`renderer-link`、`bridge`、`page`、`agentd`、`host`、`helper`；`agentd-error.jsonl`：`agentd` |
| `code` | 错误码，查本页末尾的表 |
| `message` | 一行英文说明，最多 300 字符；外壳各码的写法见 `app/electron/src/common/error-record.ts` 的 `ERROR_CODES`；后台服务主要的写法见 `agent/agentd/daemon/tracing.py`（`<来源> turn failed: …`）和 `agent/agentd/api/handler.py`（`<路由> <码>`） |
| `detail` | 可选，原文细节（异常、退出原因、角色画面的 `error:` 行），最多 500 字符 |
| `turn_id`、`trace_id` | 可选，出错的对话轮次，用来查 `trace_events` |
| `req` | 可选，出错的 op 或路由（`<方法> <路径>`） |
| `cause`、`stage` | 可选，为什么失败、做到哪一步，取自 `protocol/errors/faults.json` |
| `errors` | 可选，异常链，根因在前；每段是类型和出错位置（应用自己代码的 `文件:行:列`，原生代码是 `模块+0x偏移`） |
| `errno`、`exit` | 可选，系统的错误名；进程的退出码或信号 |
| `pid`、`up` | 可选，出错的进程和它运行了多少秒 |
| `engine` | 可选，出错的本地模型：组件版本、模型、在哪种设备上跑 |
| `build` | 出错时运行的版本和提交 |
| `count` | 这一行代表几次。同一 `component`、`code`、`message`、`stage`、`exit`、`cause` 和位置在一分钟内重复时合成一行并计数；后台服务带 `turn_id` 的记录不合并 |

外壳和后台服务各写一份错误记录。异常和退出详情可能包含用户内容，分享前请检查原文。求助时优先用「复制诊断信息」。

## 查角色的一轮对话

在开发者模式里打开「诊断 › 对话轮次」。列表最多载入近 24 小时的 200 轮。可以搜开头几个字、轮次号、模型、错误码，也可以粘贴 `turn_id` 或 `trace_id`。错误面板中带轮次的记录可以直接打开对应详情。「查看日志」列出这一轮前后的日志，同一时段也可能有别的任务。

需要查更早的记录或独立动作时，在源码根目录运行以下命令。把目录换成上表的后台服务状态目录，把占位符换成实际的标识。工具只读已有的数据库，事件来自 `activity.sqlite` 的 `trace_events` 表。

```sh
python3 -I tools/dev/inspect_activity.py summary "<后台服务状态目录>" --check
python3 -I tools/dev/inspect_activity.py events "<后台服务状态目录>" --turn "<turn_id>"
python3 -I tools/dev/inspect_activity.py events "<后台服务状态目录>" --kind motion.chosen --kind motion.state --kind behavior.refused --behavior
```

- `summary` 给出数据库、写前日志和目录顶层 JSON 文件的大小。加 `--check` 对每个在用的库执行 SQLite 快速检查。它不能判断一轮对话是否记录完整。
- `events` 默认显示最近 50 条匹配事件，按写入顺序排列。把返回的 `before` 数字传给 `--before` 查看更早的记录。`--turn` 会带出同一轨迹里没有轮次号的事件。用 `--trace` 查一条轨迹，用 `--event` 加上一条记录的 `causation_id` 回查它的起因。
- `input.received` 是输入，`turn.settled` 记录结束状态和错误码。独立动作可以没有任何对话。用 `--epoch` 指定一次运行的 `producer_epoch`。对照动作选择 `motion.chosen`、发出 `behavior.dispatched`、拒绝 `behavior.refused`、回执 `behavior.receipt` 和实际状态 `motion.state`，不要单凭选择记录判断已经播放。
- 默认输出不含对话正文、工具参数和异常原文。加 `--behavior` 会显示本地动作名、阶段和原因，分享前先看一遍。完整参数见 `events --help`。

## 复制诊断信息

**设置 › 关于 › 复制诊断信息** 把一段纯文本放进剪贴板：版本和构建号、平台、各子进程（后台服务、角色画面、外置服务）的状态、`error.jsonl` 和 `agentd-error.jsonl` 里各错误码的次数和最近一次时间，有崩溃转储时再加它们的文件名。不含对话正文和记忆内容。提 issue 时附上它，再附相关日志的片段。旁边的「日志目录」直接打开 `<应用数据目录>/logs`；这一行只在开发者模式下显示，先在同一分组打开「开发者模式」。

## 按组件排障

### 角色包与画面

- 角色没出现、只显示文字：从源码构建时没有角色画面，这是正常的（见[参与贡献](../CONTRIBUTING.md)）。发行版里先看 `avatar.log` 的最后一行 `error: <码>: <详情>`，再看 `error.jsonl` 里的 `host_exit`。
- `pack_*`、`invalid_*`、`missing_*` 等码说明角色包本身不完整或格式不对：到「角色」页用「导入角色」重新导入这个包；仍失败时换一个完整的包。
- `gpu_unavailable`：更新显卡驱动；Windows 上角色画面需要装了 Vulkan 的驱动。
- 实时预览（`preview_*`）失败时先点重试；`preview_adapter_mismatch` 在系统的图形设置里给 app 指定同一块显卡。
- 角色切换失败（`switch_failed`）的 `message` 是 `<原角色> -> <新角色> <码>`，按其中的码查下表。

### 对话与模型

- 一轮对话失败时，`agentd-error.jsonl` 里有一行 `<来源> turn failed: …`，码是模型服务报错的类别（`quota_exhausted` 余额或额度不足、`rate_limited` 限流、`provider_overloaded` 服务过载、`provider_error` 服务内部出错、`auth_expired`、`access_denied`、`context_too_long`、`model_unavailable`、`request_rejected`、`refusal`），或 `timeout`、`network`、`cli_exit_<n>`、`unknown` 等。各家服务把同一类错误放在不同的 HTTP 状态码下（例如余额不足：DeepSeek 是 402，OpenAI、Kimi、智谱是 429），所以按报错原文分类，原文认不出时才看状态码。
- 先到 **设置 › AI 引擎** 点「重新检测」，看停在哪一步；登录过期或没选模型都在这里改。Pi 引擎在「模型」区有「测试连接」。
- `network`：检查网络和系统的代理设置（app 自动使用系统的代理设置）。`rate_limited`、`provider_overloaded`、`provider_error`：等一会儿再试；`quota_exhausted`：到模型服务充值或检查账号额度；app 自己的每日上限在 **设置 › AI 引擎 › 用量上限**。
- 后台服务没有响应（界面显示「后台服务没有恢复」）：看 `agentd.log` 的最后几行和 `error.jsonl` 里的 `agentd_exit`（它自己退出）或 `agentd_unresponsive`（它卡住一分钟，被应用重启）。诊断页右下的「重启」里有「重启后台服务」。
- 想知道这一轮里角色看到了什么、调了哪些工具，按上面的方法查 `trace_events`。

### 声音

- `speech_failed`：这一句没合成出声音。到 **功能 › 语音** 看语音状态写的原因；用外部语音服务时，点「测试连接」看它能否连上。
- 本机语音引擎的输出在后台服务状态目录的 `breeze_cpp/logs/server.out`（Breeze）和 `gsv_cpp/logs/`（内置的 GPT-SoVITS），超过 1 MiB 时在下次启动时清空；外置语音服务的本机命令记在 `services.log`。
- 用 Breeze 时，语音状态的原因码（`/diag/state` 的 `connections.tts.reason`，界面写成「不支持：…」或「启动失败：…」）和对应的办法：
  - `not_configured:breeze_cpp`（Breeze 语音引擎未安装或文件不完整）：这个 app 里没有 `voice.breeze` 组件。
  - `breeze_model_absent`（尚未安装 Breeze 语音模型）：到「功能 › 语音」下载或导入一个模型。模型不会自己下载。
  - 模型下载失败：失败原因显示在「功能 › 语音」，也不是语音原因码。`download` 是没下完整，再点下载会从已下的部分接着下；`disk_space` 是磁盘剩余空间不够；`io` 是读写文件失败；`error:<异常类型>` 是其他错误，冒号后是异常的类型名。
  - `sha256`：下载完成后算一次 sha256，和目录里的不符，文件已删除。重新下载；仍不符时在设置里把下载来源 `voice_model_source` 换成另一个。导入的 `.gguf` 不做这项检查。
  - 内存不够：没有专门的原因码。模型装不进内存或显存时 `breeze-server` 退出，原因是 `engine_failed:server_exited: <退出码>`，连续崩 5 次后是 `engine_failed:crash_loop: …`（界面：语音引擎异常），详情看 `breeze_cpp/logs/server.out`。到「功能 › 语音」换更小的模型，每个模型旁有估计内存。Windows 上本机动作生成运行时，显存不超过 8.5 GiB 的卡会先卸下 Breeze 的模型，这段时间的句子要等到装回，等不到时是 `engine_not_ready`。
  - `engine_broke`（语音引擎中断）：内置引擎的进程在合成时断开或 120 秒没有回应。它会自己重新启动，下一句照常。反复出现时看 `breeze_cpp/logs/server.out`。
  - `engine_not_ready`（语音引擎还没准备好）：一句话等了 120 秒，内置引擎仍没载入模型。稍后再试；硬盘慢或内存紧张时换更小的模型。
  - `unsupported:no_reference`（当前角色缺少参考音频）：角色包里没有这个声线语言的参考音频，用户也没传过。用 Breeze 时到角色页「语音 › 声线」里上传一段；内置的 GPT-SoVITS 只用角色包里的，换成 Breeze。
  - `unsupported:language_unsupported`（Breeze 暂不支持当前语言）：Breeze 只会说 `zh` 和 `en`，日语声线不行。到「功能 › 语音」换成 GPT-SoVITS。

### 系统权限

- `permission_denied`：系统没有授予需要的权限，`message` 写着是哪一项。到 **设置 › 隐私与数据 › 系统权限** 看各项状态，并按提示去系统设置授权。
- `helper_exit`、`helper_protocol_mismatch`：看 `helper.log`；后者说明系统助手与 app 版本不一致，重新安装 app。
- 屏幕感知读不到窗口时，再看 `agentd-error.jsonl` 里有没有 `blacklist_unreadable`：排除名单读不出来时，所有窗口都会被挡住，到 **功能 › 屏幕感知** 的「排除的应用与网站」重新保存。

### 页面与外壳

- `page_exception`：页面抛了异常，`message` 带路由，`detail` 带出错的组件或源码位置。切到别的页面再回来；反复出现时复制诊断信息提 issue。
- `op_failed`：页面调用的一个 op 失败了，`message` 是 `<op> <码>`；有 `detail` 时它是原因的文案键，例如 `appMain:shared.disconnected` 是与角色的连接已断开，全文在 `protocol/i18n/zh-Hans/appMain.json`。
- `host_message_rejected`：角色画面发来一条不合协议的消息，被外壳丢掉；偶尔一次可以不管。
- `crash_loop`：某个子进程 300 秒内崩溃了 5 次，外壳改为每分钟重启它一次；一直不好时看对应的日志，再重新打开 app。

## 错误码

修法一栏是界面里给这个码的修复动作。`cli_exit_<n>` 代表所有以 `cli_exit_` 开头的码。本表由 `python3 -I protocol/tools/gen_errors.py --write` 从 `protocol/errors/errors.json` 和 `protocol/i18n/zh-Hans/` 生成，不要手改。

<!-- BEGIN:error-codes -->
| 码 | 组件 | 原因 | 下一步 | 修法 |
|---|---|---|---|---|
| `switching` | renderer | 另一次角色切换还没有完成 | 等当前切换结束后再试 | — |
| `load_failed` | renderer | 角色画面没能载入这个角色 | 查看日志里的详情；反复出现时重新导入这个角色包 | 打开日志目录、导入角色包 |
| `pack_rejected` | renderer | 角色包没有通过角色画面的检查 | 重新导入这个角色包 | 导入角色包 |
| `pack_frame_missing` | renderer | 角色包缺少渲染数据文件 | 重新导入这个角色包 | 导入角色包 |
| `pack_clip_missing` | renderer | 角色包缺少它要用的动作文件 | 重新导入这个角色包 | 导入角色包 |
| `expression_mapping_unadaptable` | renderer | 角色包的表情设置与当前版本的应用不兼容 | 更新应用，或重新导入这个角色包 | 导入角色包 |
| `gpu_unavailable` | renderer | 这台电脑的显卡现在无法运行角色画面 | 更新系统和显卡驱动后重新打开应用；仍不行时复制诊断信息 | 复制诊断信息 |
| `host_exit` | renderer | 角色画面意外退出 | 查看日志；应用会自动重启它 | 打开日志目录 |
| `startup_timeout` | renderer | 角色画面没有在限定时间内完成启动 | 重新打开应用；仍失败时查看日志 | 打开日志目录 |
| `unknown_character` | library | 角色库里没有这个角色 | 重新导入这个角色包 | 导入角色包 |
| `catalog_character_identity_mismatch` | library | 角色库条目指向的是另一个角色的包 | 重新导入这个角色包 | 导入角色包 |
| `missing_or_escaping_file` | library | 角色包缺少文件，或有文件指向包外 | 重新导入这个角色包 | 导入角色包 |
| `invalid_persona_or_lore` | library | 角色包里的人设或设定资料已损坏 | 重新导入这个角色包 | 导入角色包 |
| `missing_character_definition` | library | 角色包缺少角色定义文件 | 换一个完整的角色包再导入 | 导入角色包 |
| `invalid_json` | library | 角色包里有文件内容损坏，无法读取 | 重新导入这个角色包 | 导入角色包 |
| `invalid_character_id` | library | 角色包里的角色标识写法不对，或已被另一个角色占用 | 换一个正确的角色包再导入 | 导入角色包 |
| `invalid_character_version` | library | 角色包的版本号无效 | 换一个正确的角色包再导入 | 导入角色包 |
| `missing_display_name` | library | 角色包缺少角色名 | 换一个正确的角色包再导入 | 导入角色包 |
| `character_definition_too_large` | library | 角色包的角色定义文件过大 | 换一个正确的角色包再导入 | 导入角色包 |
| `invalid_package` | library | 角色包内容损坏或格式不对 | 重新导入这个角色包 | 导入角色包 |
| `package_of_another_version` | library | 这个角色包不是给当前版本的应用用的 | 导入给当前版本用的角色包 | 导入角色包 |
| `nothing_to_undo` | library | 没有可撤销的角色包改动 | 改动后过了 7 天或又有新改动，就不能再撤销 | — |
| `file_in_use` | library | 有别的程序正在使用角色包的文件 | 关闭那个程序或稍等片刻，再试一次 | — |
| `file_access_denied` | library | 没有权限读写角色包或角色库的文件 | 把角色包移到别的文件夹再试；仍不行，请检查安全软件和系统的文件权限设置 | — |
| `upgrade_base_changed` | library | 升级时这个角色同时在别处被改动了，这次升级没有生效 | 再升级一次 | — |
| `runtime_symlink` | library | 角色包里有链接或快捷方式 | 换一个不含链接的角色包再导入 | 导入角色包 |
| `unsupported_package_file` | import | 所选文件不是角色包 | 选择角色包文件后重试 | 导入角色包 |
| `duplicate_character_in_selection` | import | 所选位置里有多个同一角色的包，只导入了其中一个 | 只选一个版本的包再导入 | 导入角色包 |
| `character_installed_requires_replace` | import | 已装有同一角色 | 打开「覆盖已安装版本」后再导入 | 导入角色包 |
| `same_version_different_content` | import | 与已装角色版本相同、内容不同 | 确认要替换时打开「覆盖已安装版本」后再导入 | 导入角色包 |
| `alias_collision` | import | 角色别名与已装角色冲突 | 先删除冲突的角色，或换一个角色包 | 导入角色包 |
| `unsupported_model` | import | 这个模型文件不能导入 | 看具体原因，修好或换一个模型文件后再导入 | 导入角色包 |
| `unsupported_base` | import | 这个角色不能给模型提供动作和光照 | 在「动作和光照取自」里换一个角色 | 导入角色包 |
| `missing_base` | import | 给模型提供动作和光照的角色不在角色库里 | 先导入那个角色包，或换一个角色 | 导入角色包 |
| `unsupported_archive` | import | 只支持 ZIP 压缩包，或这个 ZIP 已损坏 | 请先解压，再选整个文件夹；压缩包可能已损坏，请重新下载或重新打包 | 导入角色包 |
| `unsupported_texture` | import | 模型的贴图用不了：有一张读不出来、放在模型文件之外，或者贴图加起来太大 | 把贴图转成 PNG 并嵌进模型文件；太大时先缩小或合并贴图，再导入 | 导入角色包 |
| `plugin_not_archive` | import | 这个文件不是插件包，或已经损坏 | 选择 .acplugin 或 .zip 文件，或含 plugin.json 的文件夹 | — |
| `plugin_unsupported_kind` | import | 只能导入 .acplugin、.zip 文件或文件夹 | 重新选择 | — |
| `plugin_too_large` | import | 插件包超过 16 MB | 换一个更小的插件包，或联系插件作者 | — |
| `plugin_too_many_files` | import | 插件包里的文件超过 64 个 | 联系插件作者精简后再导入 | — |
| `plugin_has_link` | import | 插件包里有快捷方式或链接文件 | 去掉其中的链接后再导入 | — |
| `plugin_manifest_missing` | import | 插件包里没有 plugin.json，或 plugin.json 读不出 | 确认文件夹里直接放着 plugin.json | — |
| `plugin_invalid_id` | import | 插件的标识写法不对 | 联系插件作者修正 plugin.json 里的 id | — |
| `plugin_invalid_manifest` | import | plugin.json 里有一项写法不对 | 联系插件作者修正 | — |
| `preview_adapter_mismatch` | preview | 实时预览与本窗口不在同一块显卡上，画面无法共享 | 查看日志；在系统图形设置里给应用指定同一块显卡后重试 | 打开日志目录 |
| `preview_first_frame_timeout` | preview | 实时预览没有按时送来第一帧画面 | 点击重试 | — |
| `preview_pack_load_failed` | preview | 实时预览没能载入这个角色包 | 重新导入这个角色包 | 导入角色包 |
| `preview_request_invalid` | preview | 实时预览收到了它不能执行的请求 | 重试；仍失败时查看日志 | 打开日志目录 |
| `preview_render_failed` | preview | 实时预览画这一帧时出错 | 点击重试；反复出现时查看日志 | 打开日志目录 |
| `preview_disconnected` | preview | 实时预览服务断开了 | 点击重试 | — |
| `preview_failed` | preview | 实时预览没有显示出来 | 重新打开实时预览；反复出现时重新导入这个角色包，仍失败时查看日志 | 导入角色包、打开日志目录 |
| `superseded` | shell | 这次请求已被之后的请求取代 | 无需处理 | — |
| `not_connected` | shell | 角色还没在桌面上运行 | 先让角色出现在桌面上，再试一次 | — |
| `connection_lost` | shell | 应用与角色画面的连接中断了 | 稍后重试；应用会自动重连 | — |
| `switch_timeout` | shell | 角色画面没有在限定时间内完成角色切换 | 重试；仍失败时查看日志 | 打开日志目录 |
| `same_character` | shell | 当前已是这个角色 | 无需处理 | — |
| `wrong_character` | shell | 桌面上载入的是另一个角色 | 查看日志里所请求角色的失败原因 | 打开日志目录 |
| `pipe_in_use` | shell | 角色连接通道被另一个进程占用 | 这个应用开了不止一个时，全部退出后重新打开 | — |
| `link_start_failed` | shell | 应用没能建立与角色画面的连接通道 | 重新打开应用；仍失败时查看日志 | 打开日志目录 |
| `crash_loop` | shell | 这个进程短时间内反复崩溃，现在隔一会儿自动再试一次 | 稍等它自己恢复；一直不好时查看日志或重新打开应用 | 打开日志目录、复制诊断信息 |
| `op_failed` | shell | 界面要求的一项操作没有完成 | 再试一次；反复出现时复制诊断信息 | 复制诊断信息 |
| `host_message_rejected` | shell | 角色画面送来的一项内容应用认不出，已跳过 | 无需处理；反复出现时复制诊断信息 | 复制诊断信息 |
| `shell_exception` | shell | 应用内部出错了，刚才的操作可能没有完成 | 再试一次；反复出现时重新打开应用并复制诊断信息 | 复制诊断信息 |
| `shell_process_gone` | shell | 应用的一个画面进程意外退出，已自动恢复 | 无需处理；反复出现时复制诊断信息 | 复制诊断信息 |
| `page_exception` | shell | 页面出错了，部分内容可能没有显示 | 切到别的页面再回来；反复出现时复制诊断信息 | 复制诊断信息 |
| `switch_failed` | shell | 角色没有切换成功 | 换回之前的角色，或重新导入这个角色包后再切换 | 打开日志目录 |
| `role_not_saved` | shell | 没能保存所选的角色，这次没有切换 | 检查磁盘空间后再试一次 | — |
| `import_failed` | shell | 角色包没有导入成功 | 检查文件是否完整后再导入一次；仍失败时打开详情复制诊断信息 | 导入角色包 |
| `config_unreadable` | shell | 设置文件读不出来，这次修改没有保存 | 在「设置」里点「打开配置文件」，改好内容后再试 | — |
| `write_failed` | shell | 没能写入设置文件，这次修改没有保存 | 关掉正在使用 config.json 的程序，再试一次 | — |
| `disk_full` | shell | 磁盘空间不足，这次修改没有保存 | 腾出一些空间后再试 | — |
| `no_state` | agentd | 后台服务尚未就绪 | 稍后重试 | — |
| `no_library` | agentd | 后台服务没有角色库 | 导入一个角色包 | 导入角色包 |
| `character_changed` | agentd | 角色状态已变更 | 等角色切换完成后，再操作一次 | — |
| `unknown_switch` | agentd | 后台服务找不到这次切换的记录 | 重新发起切换 | — |
| `commit_failed` | agentd | 后台服务没能完成角色切换 | 查看日志后重试 | 打开日志目录 |
| `internal_error` | agentd | 后台服务处理这项请求时出错 | 查看日志 | 打开诊断、打开日志目录、复制诊断信息 |
| `startup_failed` | shell | 应用的一个部分没能启动 | 重新打开应用；仍失败时复制诊断信息 | 打开日志目录、复制诊断信息 |
| `engine_failed` | agentd | 本机的语音、动作或动捕引擎没能正常运行 | 应用会自动再试；反复出现时重新下载这个组件 | 打开日志目录、复制诊断信息 |
| `install_failed` | agentd | 组件或模型没有安装成功 | 检查网络和磁盘空间后重新下载 | 打开日志目录、复制诊断信息 |
| `agentd_exit` | agentd | 后台服务意外退出 | 查看日志；应用通常会自动重启它，一直起不来时复制诊断信息 | 打开日志目录、复制诊断信息 |
| `agentd_unresponsive` | agentd | 后台服务卡住了，没有响应 | 应用会自动重启它；反复出现时复制诊断信息 | 打开日志目录、复制诊断信息 |
| `local_data_newer_version` | agentd | 本地数据来自更新版本的应用，当前版本无法读取 | 在「设置 › 隐私与数据」里「删除所有本地数据」，或装回更新版本的应用 | 打开数据设置 |
| `store_damaged` | agentd | 存放对话、记忆和提醒的文件损坏了，也没有能用的备份，后台服务启动不了 | 你自己另外备份过这个文件时，先退出应用，再用它换掉损坏的那份；没有时，在「设置 › 隐私与数据」里「删除所有本地数据」，重新开始 | 打开数据设置 |
| `store_restored` | agentd | 存放对话、记忆和提醒的文件损坏了，已经换成最近一次的备份 | 备份之后的对话、记忆、提醒和任务没有了，要用的重新添加 | — |
| `store_copy_failed` | agentd | 今天没能备份对话和记忆：磁盘快满了，或者存放它们的文件损坏了 | 先腾出一些磁盘空间，再重启后台服务；文件损坏而之前的备份还在时，重启会换上那份备份 | — |
| `no_disk_space` | agentd | 磁盘满了，后台服务启动不了 | 腾出一些空间，再重启后台服务 | 打开诊断 |
| `delete_incomplete` | agentd | 模型文件没能全部删掉，可能有别的程序正打开着它 | 稍后再删一次；仍删不掉时重启应用后再删 | — |
| `http_4xx` | agentd | 后台服务没有接受这项请求 | 检查填写的内容后重试；反复出现时复制诊断信息 | 复制诊断信息 |
| `http_5xx` | agentd | 后台服务处理这项请求时出错 | 稍后重试；反复出现时重启后台服务 | 打开诊断、复制诊断信息 |
| `speech_failed` | agentd | 这句回复没有合成出声音 | 重新测试语音服务；仍不行时到「功能」里检查「语音合成」 | 重新测试语音服务、打开语音合成设置 |
| `blacklist_unreadable` | agentd | 排除名单读不出来，修好之前角色看不到任何窗口 | 在「功能 › 屏幕感知」里重新保存排除名单 | 打开排除名单 |
| `timeout` | agentd | 这次请求等了太久仍无响应，已经超时 | 再试一次；反复出现时测试一下模型连接 | 重新测试模型连接 |
| `auth_expired` | provider | 对话用的模型账号登录已过期 | 在设置的「AI 引擎」页重新登录后再试 | 打开 AI 引擎设置、重新测试模型连接 |
| `credentials_rejected` | provider | 模型服务不接受当前的 API Key | 在设置的「AI 引擎」页检查或重新填写 API Key 后再试 | 打开 AI 引擎设置、重新测试模型连接 |
| `model_list_unavailable` | provider | 这个模型服务没有提供可用的模型列表 | 在设置的「AI 引擎」页直接填写模型 ID | 打开 AI 引擎设置 |
| `rate_limited` | provider | 向模型发得太频繁，被暂时限制了 | 等一会儿再发 | — |
| `network` | provider | 连不上需要的网络服务 | 检查网络和系统的代理设置后重试 | 重新测试模型连接 |
| `cli_exit_<n>` | agentd | 负责对话的程序意外退出了 | 再发一次；反复出现时在设置的「AI 引擎」页重新检测 | 打开 AI 引擎设置、打开日志目录 |
| `quota_exhausted` | provider | 模型账号余额不足或可用额度已经用完 | 去模型服务那边充值或换个账号，再到设置的「AI 引擎」页重新检测 | 打开 AI 引擎设置 |
| `refusal` | provider | 模型拒绝回答这次的内容 | 换个说法再试 | — |
| `tool_failed` | agentd | 角色这次用到的工具没有做成 | 检查相关的文件或操作后重试 | — |
| `provider_overloaded` | provider | 模型服务现在太忙，暂时接不了请求 | 过一会儿再试；一直这样可以在设置的「AI 引擎」页换个模型 | 打开 AI 引擎设置 |
| `provider_error` | provider | 模型服务那边出了错，这次请求没有完成 | 再试一次；反复出现时等模型服务恢复后再用 | 重新测试模型连接 |
| `access_denied` | provider | 当前模型账号没有权限用这个模型，或所在地区不受支持 | 在设置的「AI 引擎」页换个模型或账号 | 打开 AI 引擎设置 |
| `context_too_long` | provider | 这次发给模型的内容太长，超过了模型能读的上限 | 开一个新话题再试，或在设置的「AI 引擎」页换个能读更长内容的模型 | 打开 AI 引擎设置 |
| `model_unavailable` | provider | 模型服务找不到当前选的模型，它可能已经下线或改了名字 | 在设置的「AI 引擎」页重新选一个模型 | 打开 AI 引擎设置 |
| `request_rejected` | provider | 模型服务不接受这次请求的内容或参数 | 再试一次；反复出现时在设置的「AI 引擎」页换个模型 | 打开 AI 引擎设置 |
| `model_tools_unsupported` | provider | 当前选的模型不支持工具调用，角色没法用它 | 在设置的「AI 引擎」页换一个支持工具调用的模型 | 打开 AI 引擎设置 |
| `local_model_offline` | provider | 本机的模型服务没有运行 | 先启动它（如 Ollama、LM Studio），再到设置的「AI 引擎」页重新测试连接 | 重新测试模型连接 |
| `context_window_too_small` | provider | 这个模型一次能读的内容太少，角色设定和工具说明没有送全 | 在 Ollama 的设置里把上下文长度（Context length）调到 16384 或更大，再到设置的「AI 引擎」页重新测试连接 | 重新测试模型连接 |
| `no_llm` | agentd | 还没有可用的对话模型 | 在设置的「AI 引擎」页登录账号或配置模型后再试 | 打开 AI 引擎设置、重新测试模型连接 |
| `select_model` | agentd | 还没有选好对话用的模型 | 在设置的「AI 引擎」页选好模型后再试 | 打开 AI 引擎设置 |
| `run_timeout` | agentd | 这件事做得太久，已被停下 | 再试一次；事情较大时分成几步让角色做 | — |
| `run_busy` | agentd | 角色还在处理上一件事 | 等当前回复结束，或先停下它再发 | — |
| `runner_disconnected` | agentd | 负责对话的程序中途断开了 | 再发一次；反复出现时重启后台服务 | 打开诊断 |
| `pilot_left` | agentd | 代为回答的程序断开了，这句没有说完 | 重新接上它，或换个话题直接和角色说话 | — |
| `pilot_silent` | agentd | 机器人没有回话 | 看看机器人那边是否在运行、是否报错，然后再说一次 | — |
| `pilot_unreachable` | agentd | 连不上机器人 | 确认机器人在运行、地址没有填错，然后再说一次 | — |
| `pilot_refused` | agentd | 机器人不接受现在的密钥 | 在「功能 › 外部智能体接入」里改正它的密钥 | — |
| `pilot_failed` | agentd | 机器人回话时出错了 | 详情里有它给出的原因；修好后再说一次 | — |
| `restarted_mid_reply` | agentd | 回复写到一半时程序重新启动了，这条回复没有写完 | 点「重试」再发一次 | — |
| `runner_not_running` | agentd | 负责对话的程序没有在运行 | 在设置的「AI 引擎」页重新检测；仍不行时重启后台服务 | 打开 AI 引擎设置、打开诊断 |
| `sdk_startup_timeout` | agentd | 负责对话的程序没有按时启动 | 在设置的「AI 引擎」页重新检测后再试 | 打开 AI 引擎设置 |
| `sdk_unavailable` | agentd | 负责对话的程序缺少需要的部分 | 在设置的「AI 引擎」页重新检测；仍不行时重新安装应用 | 打开 AI 引擎设置 |
| `pi_runtime_unavailable` | agentd | 内置的对话程序没能启动 | 在设置的「AI 引擎」页重新检测后再试 | 打开 AI 引擎设置、打开日志目录 |
| `unknown_tool` | agentd | 角色想用一个不存在的工具 | 再发一次；反复出现时复制诊断信息 | 复制诊断信息 |
| `frame_too_large` | agentd | 这次要传给模型的内容太大，没能送出 | 缩短内容或少带几个文件后再试 | — |
| `plugin_invalid_setting` | agentd | 这个设置值插件不接受 | 重新选择或输入 | — |
| `helper_exit` | helper | 系统助手进程意外退出 | 查看日志；应用会自动重启它，一直不好时重新打开应用 | 打开日志目录 |
| `part_failed` | renderer | 角色画面或系统助手的一个功能出错，其他功能继续运行 | 无需处理；反复出现时复制诊断信息 | 打开日志目录、复制诊断信息 |
| `helper_protocol_mismatch` | helper | 系统助手与当前应用的版本不一致 | 重新安装应用 | — |
| `permission_denied` | helper | 系统没有授予应用这项操作所需的权限 | macOS：在系统设置里授权后重试。Windows：在系统设置里授权后重试；目标窗口以管理员身份运行时也会这样，请以管理员身份运行应用，或换一个窗口 | 打开系统权限 |
<!-- END:error-codes -->
