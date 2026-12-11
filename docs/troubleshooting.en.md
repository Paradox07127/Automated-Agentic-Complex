# Troubleshooting

[简体中文](troubleshooting.md) · [Documentation index](README.en.md)

Every failure in the app carries a stable error code. The interface shows that code's reason and next step; this page says where the logs are and how to read them, lists troubleshooting steps by component, and ends with the table of every code. The codes come from `protocol/errors/errors.json`; how each layer passes them is in [protocol/errors/README.md](../protocol/errors/README.md).

## Where the logs are

The **app data directory** below is the shell's support directory:

| Platform | App data directory | Backend state directory | Page log directory |
|---|---|---|---|
| macOS | `~/Library/Application Support/local.agenticcomplex.companion` | `~/Library/Application Support/AgenticComplex/agentd` | `~/Library/Logs/AgenticComplex` |
| Windows | `%APPDATA%\Agentic Complex` | `%LOCALAPPDATA%\Agentic Complex\agentd` | `%LOCALAPPDATA%\Agentic Complex\Logs` |

config.json lives in the app data directory; its `support_dir` and `agentd_state_dir` move the first two directories elsewhere, and with another `support_dir` the page log moves to `<app data directory>/logs`. The Dev Console uses directories of its own; see [Development and release](development.en.md).

In `<app data directory>/logs/`:

| File | Written by | Content |
|---|---|---|
| `companion.log` | shell | The shell's log: child processes starting and stopping, the link to the renderer, bridge ops |
| `agentd.log` | backend (agentd) | agentd's stdout and stderr |
| `avatar.log` | renderer | The renderer's output; before a non-zero exit its last line is `error: <code>: <detail>` |
| `helper.log` | platform helper | The helper's stderr |
| `services.log` | shell | External services (voice, motion, motion capture, model API): ssh forwarding and local commands |
| `error.jsonl` | shell | Every error the shell sees, one per line, in the format below |
| `agentd-error.jsonl` | agentd | Every error agentd sees, in the same format |

The page log directory holds `ui.log`, the web panel's log. The backend state directory holds `agentd.sqlite` (conversations, memory, trace events); the local voice engine writes `gsv_cpp/logs/server.out` and `gsv_cpp/logs/sidecar.out` there. A log over 20 MiB is renamed `<name>.1` (replacing the previous one) and a new file starts.

With **Settings › 关于 › 开发者模式** (developer mode) on, the 日志 tab of the 诊断 page shows these files.

## The error record

Each line of `error.jsonl` and `agentd-error.jsonl` is one JSON object:

```json
{"t":"2026-01-01T08:00:00.000Z","component":"agentd","code":"timeout","message":"background turn failed: TimeoutError","turn_id":"…","trace_id":"…","count":1}
```

| Field | Meaning |
|---|---|
| `t` | UTC time, ISO 8601, to the millisecond |
| `component` | The part that wrote it. `error.jsonl`: `shell`, `renderer-link`, `bridge`, `page`, `agentd`, `host`, `helper`, `tts`; `agentd-error.jsonl`: `agentd` |
| `code` | The error code; see the table at the end of this page |
| `message` | One English line, at most 300 characters; what each code writes is in `ERROR_CODES` of `app/electron/src/common/error-record.ts` and the module docstring of `agent/agentd/daemon/error_record.py` |
| `detail` | Optional raw detail (exception, exit cause, the renderer's `error:` line), at most 500 characters |
| `turn_id`, `trace_id` | Optional: the conversation turn that failed, the key into `trace_events` |
| `req` | Optional: the op or route (`<METHOD> <path>`) that failed |
| `count` | How many occurrences the line stands for. Repeats of the same `component`, `code` and `message` within a minute fold into one line with a count |

Records hold no prompts, conversation text, tool input, file contents, query values or secrets. The shell and agentd each write their own file.

## Looking into one turn

When the character answers off the point, moves or speaks wrongly, or a turn never ends, read the `trace_events` table of `agentd.sqlite` in the backend state directory. **Open it read-only**; a running agentd is not disturbed:

```sh
python3 -I -c "import sqlite3, sys; db = sqlite3.connect(f'file:{sys.argv[1]}?mode=ro', uri=True); [print(*r, sep=' | ') for r in db.execute(\"SELECT t_wall, producer, kind, status, turn_id FROM trace_events ORDER BY id DESC LIMIT 50\")]" "<backend state directory>/agentd.sqlite"
```

Each row is one event of a turn: `kind` such as `input.received`, `tool.started`, `tool.settled`, `turn.settled`; `status` such as `ok`, `failed`, `cancelled`. The whole event is the `event` column (JSON); the `event` of `turn.settled` holds the turn's `error_code`. Add `WHERE turn_id = '<turn_id>'` with the `turn_id` of an error record to see that turn alone. The event format is `agent/agentd/traces/trace_format.py`. In developer mode the 对话轮次 tab of the 诊断 page shows the same table.

## Copying diagnostics

**Settings › 关于 › 复制诊断信息** (copy diagnostics) puts plain text on the clipboard: version and build, platform, the state of each child process (agentd, renderer, external services), the count and latest time of each code in `error.jsonl`, and the number of error lines in `companion.log` and `agentd.log`. It holds no conversation text or memory. Attach it to an issue together with excerpts of the relevant logs. The 日志目录 row beside it opens `<app data directory>/logs`.

## Troubleshooting by component

### Character packages and the picture

- No character, text only: a build from source has no renderer; that is expected (see [Contributing](../CONTRIBUTING.md)). In a release, read the last `error: <code>: <detail>` line of `avatar.log`, then `host_exit` in `error.jsonl`.
- Codes such as `pack_*`, `invalid_*` and `missing_*` mean the package itself is incomplete or malformed: import it again in the import pane of the 角色 page; if it still fails, use a complete package. `pack_abi_mismatch` means the package does not match this version.
- `gpu_unavailable`: update the graphics driver; on Windows the renderer needs a driver with Vulkan.
- When the live preview fails (`preview_*`), retry first; for `preview_adapter_mismatch`, assign the app one GPU in the system's graphics settings.
- A failed character switch (`switch_failed`) has the `message` `<from> -> <to> <code>`; look that code up below.

### Conversation and models

- A failed turn leaves a `<source> turn failed: …` line in `agentd-error.jsonl` with a code: the class of the model service's error (`quota_exhausted` balance or quota used up, `rate_limited`, `provider_overloaded`, `provider_error` internal error, `auth_expired`, `access_denied`, `context_too_long`, `model_unavailable`, `request_rejected`, `refusal`), or `timeout`, `network`, `cli_exit_<n>`, `unknown` and others. Services put the same class under different HTTP statuses (an empty balance is 402 at DeepSeek and 429 at OpenAI, Kimi and Zhipu), so the error text decides the class and the status only when the text is not recognized.
- Open **Settings › 内核** and press 重新检测 (re-check) to see which step it stops at; an expired login or a missing model is fixed there. With the Pi AI Engine, its 模型 section has 测试连接 (test connection).
- `network`: check the network and **Settings › 服务 › 代理**. `rate_limited`, `provider_overloaded`, `provider_error`: wait and try again; `quota_exhausted`: top up or check the model account's quota with the service; the app's own daily caps are in **Settings › 内核 › 用量上限**.
- The backend does not answer (the interface says the backend is disconnected): read the last lines of `agentd.log` and `agentd_exit` in `error.jsonl`. In developer mode, **Settings › 关于 › 后台服务** has 重启后台服务 (restart backend).
- To see what the character was given and which tools it called in a turn, read `trace_events` as above.

### Voice

- `speech_failed`: a line got no audio. Press 测试 under **Settings › 交流 › 语音合成** to see whether the voice service answers.
- `tts_token_missing`: the voice service has an address but no token; enter it in the same place.
- The local voice engine writes to `gsv_cpp/logs/` in the backend state directory; connections to an external voice service (ssh forwarding, local command) go to `services.log`. Deploying one is in [Deploying the voice service](guides/tts-deploy.en.md).

### System permissions

- `permission_denied`: the system has not granted a permission; the `message` names it. **Settings › 能力 › 系统权限** shows each one; grant it in the system settings as the row says.
- `helper_exit`, `helper_protocol_mismatch`: read `helper.log`; the latter means the helper and the app are different versions, so reinstall the app.
- When screen awareness reads no window, look for `blacklist_unreadable` in `agentd-error.jsonl`: while the exclusion list cannot be read every window is hidden. Save the list again under **Settings › 感知 › 排除名单与允许名单**.

### Pages and the shell

- `page_exception`: a page threw; the `message` carries the route and `detail` the failing component or source position. Switch to another page and back; if it repeats, copy diagnostics and open an issue.
- `op_failed`: an op a page called failed; the `message` is `<op> <code>`.
- `host_message_rejected`: the renderer sent a message against the protocol and the shell dropped it; once in a while is harmless.
- `crash_loop`: a child process crashed 5 times within 300 seconds and the shell stopped restarting it; read its log, then reopen the app.

## Error codes

The Fix column lists the action ids the interface offers for the code (their labels are in `actions` of `protocol/errors/errors.json`). Reasons and next steps are the Chinese text the app shows. `cli_exit_<n>` stands for every code that starts with `cli_exit_`. The table is written by `python3 -I protocol/tools/gen_errors.py --write` from `protocol/errors/errors.json`; do not edit it by hand.

<!-- BEGIN:error-codes -->
| Code | Component | Reason | Next step | Fix |
|---|---|---|---|---|
| `switching` | renderer | 另一次角色切换还没有完成 | 等当前切换结束后再试 | — |
| `load_failed` | renderer | 角色渲染程序没能载入这个角色 | 查看日志里的详情；反复出现时重新导入这个角色包 | `reveal_logs`, `open_import` |
| `pack_rejected` | renderer | 角色包没有通过角色渲染程序的检查 | 重新导入这个角色包 | `open_import` |
| `pack_frame_missing` | renderer | 角色包缺少渲染数据文件（frame.bin） | 重新导入这个角色包 | `open_import` |
| `pack_clip_missing` | renderer | 角色包缺少它要用的动作文件 | 重新导入这个角色包 | `open_import` |
| `pack_rest_loop_missing` | renderer | 角色包缺少待机循环动作 | 重新导入这个角色包 | `open_import` |
| `pack_abi_mismatch` | renderer | 角色包的数据格式版本与当前 app 不一致 | 更新 app，或导入与当前 app 版本配套的角色包 | `open_import` |
| `pack_corrupt` | renderer | 角色包里的数据已损坏，无法读取 | 重新导入这个角色包 | `open_import` |
| `expression_mapping_unadaptable` | renderer | 角色包的表情映射与当前 app 的表情驱动不匹配 | 更新 app，或重新导入这个角色包 | `open_import` |
| `player_core_rejected` | renderer | 动画核心拒绝了这个角色包的数据 | 查看日志里的详情，再重新导入这个角色包 | `reveal_logs`, `open_import` |
| `gpu_unavailable` | renderer | 这台电脑的显卡现在无法运行角色渲染 | 更新显卡驱动后重新打开 app | — |
| `host_exit` | renderer | 角色渲染程序意外退出 | 查看日志；app 会自动重启它 | `reveal_logs` |
| `startup_timeout` | renderer | 角色渲染程序没有在限定时间内完成启动 | 重新打开 app；仍失败时查看日志 | `reveal_logs` |
| `unknown_character` | library | 角色库里没有这个角色 | 重新导入这个角色包 | `open_import` |
| `file_length_mismatch` | library | 角色包里的文件大小与清单不一致，包可能已损坏 | 重新导入这个角色包 | `open_import` |
| `catalog_character_identity_mismatch` | library | 角色库条目指向的是另一个角色的包 | 重新导入这个角色包 | `open_import` |
| `missing_or_escaping_file` | library | 角色包缺少文件，或有文件指向包外 | 重新导入这个角色包 | `open_import` |
| `invalid_persona_or_lore` | library | 角色包里的人设或设定资料已损坏 | 重新导入这个角色包 | `open_import` |
| `missing_character_definition` | library | 角色包缺少 character.json | 换一个完整的角色包再导入 | `open_import` |
| `invalid_json` | library | 角色包里的 JSON 文件无法解析 | 重新导入这个角色包 | `open_import` |
| `invalid_character_id` | library | 角色包里的角色 ID 无效 | 换一个正确的角色包再导入 | `open_import` |
| `invalid_character_version` | library | 角色包的版本号无效 | 换一个正确的角色包再导入 | `open_import` |
| `missing_display_name` | library | 角色包缺少角色名 | 换一个正确的角色包再导入 | `open_import` |
| `character_definition_too_large` | library | 角色包的 character.json 过大 | 换一个正确的角色包再导入 | `open_import` |
| `invalid_package` | library | 角色包内容损坏或格式不对 | 重新导入这个角色包 | `open_import` |
| `catalog_sync_unconfirmed` | library | 角色库变更已可见，但可能没有存到磁盘 | 再操作一次 | — |
| `upgrade_base_changed` | library | 升级时这个角色同时在别处被改动了，这次升级没有生效 | 再升级一次 | — |
| `upgrade_requires_higher_version` | library | 这个角色包的版本不比已有的新，不能用来升级 | 换一个版本更新的角色包再升级 | `open_import` |
| `runtime_symlink` | library | 角色包里有链接或快捷方式 | 换一个不含链接的角色包再导入 | `open_import` |
| `archive_unindexed_payload` | library | 角色包里有清单之外的文件 | 换一个正确的角色包再导入 | `open_import` |
| `file_manager_metadata_in_inventory` | library | 角色包的文件清单含 .DS_Store 等系统文件 | 重新打包后再导入 | `open_import` |
| `unsupported_package_file` | import | 所选文件不是角色包 | 选择角色包文件后重试 | `open_import` |
| `duplicate_character_in_selection` | import | 所选位置里有多个同一角色的包，只导入了其中一个 | 只选一个版本的包再导入 | `open_import` |
| `character_installed_requires_replace` | import | 已装有同一角色 | 打开「覆盖」后再导入 | `open_import` |
| `same_version_different_content` | import | 与已装角色版本相同、内容不同 | 确认要替换时打开「覆盖」后再导入 | `open_import` |
| `alias_collision` | import | 角色别名与已装角色冲突 | 先删除冲突的角色，或换一个角色包 | `open_import` |
| `preview_adapter_mismatch` | preview | 实时预览与本窗口不在同一块显卡上，画面无法共享 | 查看日志；在系统图形设置里给 app 指定同一块显卡后重试 | `reveal_logs` |
| `preview_first_frame_timeout` | preview | 实时预览没有按时送来第一帧画面 | 点击重试 | — |
| `preview_shared_texture_failed` | preview | 实时预览的画面无法交给窗口显示 | 点击重试；仍失败时查看日志 | `reveal_logs` |
| `preview_pack_load_failed` | preview | 实时预览没能载入这个角色包 | 重新导入这个角色包 | `open_import` |
| `preview_request_invalid` | preview | 实时预览收到了它不能执行的请求 | 重试；仍失败时查看日志 | `reveal_logs` |
| `preview_render_failed` | preview | 实时预览画这一帧时出错 | 点击重试；反复出现时查看日志 | `reveal_logs` |
| `preview_disconnected` | preview | 实时预览服务断开了 | 点击重试 | — |
| `preview_failed` | preview | 实时预览没有显示出来 | 点击重试；反复出现时重新导入这个角色包 | `open_import` |
| `superseded` | shell | 这次请求已被之后的请求取代 | 无需处理 | — |
| `not_connected` | shell | app 还没有连上角色渲染程序 | 等角色出现后再试 | — |
| `connection_lost` | shell | app 与角色渲染程序的连接中断了 | 稍后重试；app 会自动重连 | — |
| `switch_timeout` | shell | 角色渲染程序没有在限定时间内完成角色切换 | 重试；仍失败时查看日志 | `reveal_logs` |
| `same_character` | shell | 当前已是这个角色 | 无需处理 | — |
| `wrong_character` | shell | 桌面上载入的是另一个角色 | 查看日志里所请求角色的失败原因 | `reveal_logs` |
| `pipe_in_use` | shell | 角色连接通道被另一个进程占用 | 退出其他正在运行的 app 后重新打开 | — |
| `link_start_failed` | shell | app 没能建立与角色渲染程序的连接通道 | 重新打开 app；仍失败时查看日志 | `reveal_logs` |
| `crash_loop` | shell | 这个进程在 300 秒内崩溃了 5 次，已停止自动重启 | 查看日志后重新打开 app | `reveal_logs`, `copy_diagnostics` |
| `op_failed` | shell | 界面要求的一项操作没有完成 | 再试一次；反复出现时复制诊断信息 | `copy_diagnostics` |
| `host_message_rejected` | shell | 角色画面发来了一条无法识别的消息，已被忽略 | 无需处理；反复出现时更新到最新版本 | `reveal_logs` |
| `page_exception` | shell | 页面出错了，部分内容可能没有显示 | 切到别的页面再回来；反复出现时复制诊断信息 | `copy_diagnostics` |
| `switch_failed` | shell | 角色没有切换成功 | 看提示里的原因后再切换一次 | `reveal_logs` |
| `import_failed` | shell | 角色包没有导入成功 | 看提示里的原因，换一个完整的角色包再导入 | `open_import` |
| `no_state` | agentd | 后台服务尚未就绪 | 稍后重试 | — |
| `no_library` | agentd | 后台服务没有角色库 | 导入一个角色包 | `open_import` |
| `character_changed` | agentd | 角色状态已变更 | 刷新后重试 | — |
| `unknown_switch` | agentd | 后台服务找不到这次切换的记录 | 重新发起切换 | — |
| `commit_failed` | agentd | 后台服务没能完成角色切换 | 查看日志后重试 | `reveal_logs` |
| `internal_error` | agentd | 后台服务处理这项请求时出错 | 查看日志 | `restart_backend`, `copy_diagnostics` |
| `agentd_exit` | agentd | 后台服务意外退出 | 查看日志；app 会自动重启它 | `reveal_logs` |
| `local_data_newer_version` | agentd | 本地数据来自更新版本的 app，当前版本无法读取 | 重置本地数据，或装回更新版本的 app | `open_data_settings` |
| `task_already_accepted` | agentd | 这项任务已被接受，不能再继续 | 在任务页用「再派一次」重新派发 | `open_tasks` |
| `http_4xx` | agentd | 后台服务没有接受这项请求 | 检查填写的内容后重试；反复出现时复制诊断信息 | `copy_diagnostics` |
| `http_5xx` | agentd | 后台服务处理这项请求时出错 | 稍后重试；反复出现时重启后台服务 | `restart_backend`, `copy_diagnostics` |
| `speech_failed` | agentd | 这句回复没有合成出声音 | 重新测试语音服务；仍不行时到设置里检查语音合成 | `retest_voice`, `open_voice_settings` |
| `tts_token_missing` | agentd | 语音服务填了地址，但还没有填令牌 | 在设置的「交流」页填好语音服务的令牌 | `open_voice_settings` |
| `blacklist_pattern_invalid` | agentd | 排除名单里有一条窗口标题规则写法不对，修好之前角色看不到任何带标题的窗口 | 在设置的「感知」页改正这条规则，出错的是哪一条写在错误详情里 | `open_exclude_list` |
| `blacklist_unreadable` | agentd | 排除名单读不出来，修好之前角色看不到任何窗口 | 在设置的「感知」页重新保存排除名单 | `open_exclude_list` |
| `timeout` | agentd | 这次请求等了太久仍无响应，已经超时 | 再试一次；反复出现时测试一下模型连接 | `retest_model` |
| `auth_expired` | agentd | 对话用的模型账号登录已过期 | 在设置的「内核」页重新登录后再试 | `open_kernel`, `retest_model` |
| `rate_limited` | agentd | 向模型发得太频繁，被暂时限制了 | 等一会儿再发 | — |
| `network` | agentd | 连不上需要的网络服务 | 检查网络和代理设置后重试 | `open_proxy`, `retest_model` |
| `cli_exit_<n>` | agentd | 负责对话的程序意外退出了 | 再发一次；反复出现时在设置的「内核」页重新检测 | `open_kernel`, `reveal_logs` |
| `quota_exhausted` | agentd | 模型账号余额不足或可用额度已经用完 | 去模型服务那边充值或换个账号，再到设置的「内核」页重新检测 | `open_kernel` |
| `refusal` | agentd | 模型拒绝回答这次的内容 | 换个说法再试 | — |
| `tool_failed` | agentd | 角色这次用到的工具没有做成 | 检查相关的文件或操作后重试 | — |
| `provider_overloaded` | agentd | 模型服务现在太忙，暂时接不了请求 | 过一会儿再试；一直这样可以在设置的「内核」页换个模型 | — |
| `provider_error` | agentd | 模型服务那边出了错，这次请求没有完成 | 再试一次；反复出现时等模型服务恢复后再用 | `retest_model` |
| `access_denied` | agentd | 当前模型账号没有权限用这个模型，或所在地区不受支持 | 在设置的「内核」页换个模型或账号 | `open_kernel` |
| `context_too_long` | agentd | 这次发给模型的内容太长，超过了模型能读的上限 | 开一个新对话再试，或在设置的「内核」页换个能读更长内容的模型 | — |
| `model_unavailable` | agentd | 模型服务找不到当前选的模型，它可能已经下线或改了名字 | 在设置的「内核」页重新选一个模型 | `open_kernel` |
| `request_rejected` | agentd | 模型服务不接受这次请求的内容或参数 | 再试一次；反复出现时在设置的「内核」页换个模型 | `open_kernel` |
| `no_llm` | agentd | 还没有可用的对话模型 | 在设置的「内核」页登录账号或配置模型后再试 | `open_kernel`, `retest_model` |
| `select_model` | agentd | 还没有选好对话用的模型 | 在设置的「内核」页选好模型后再试 | `open_kernel` |
| `run_timeout` | agentd | 这件事做得太久，已被停下 | 再试一次；事情较大时分成几步让角色做 | — |
| `run_busy` | agentd | 角色还在处理上一件事 | 等当前回复结束，或先停下它再发 | — |
| `runner_disconnected` | agentd | 负责对话的程序中途断开了 | 再发一次；反复出现时重启后台服务 | `restart_backend` |
| `runner_not_running` | agentd | 负责对话的程序没有在运行 | 在设置的「内核」页重新检测；仍不行时重启后台服务 | `open_kernel`, `restart_backend` |
| `sdk_startup_timeout` | agentd | 负责对话的程序没有按时启动 | 在设置的「内核」页重新检测后再试 | `open_kernel` |
| `sdk_unavailable` | agentd | 负责对话的程序缺少需要的部分 | 在设置的「内核」页重新检测；仍不行时重新安装 | `open_kernel` |
| `pi_runtime_unavailable` | agentd | 内置的对话程序没能启动 | 在设置的「内核」页重新检测后再试 | `open_kernel`, `reveal_logs` |
| `tool_unavailable` | agentd | 角色想用的工具现在用不了 | 在设置的「能力」页确认相关开关已打开后重试 | — |
| `unknown_tool` | agentd | 角色想用一个不存在的工具 | 再发一次；反复出现时复制诊断信息 | `copy_diagnostics` |
| `frame_too_large` | agentd | 这次要传给模型的内容太大，没能送出 | 缩短内容或少带几个文件后再试 | — |
| `helper_exit` | helper | 系统助手进程意外退出 | 查看日志；app 会自动重启它 | `reveal_logs` |
| `helper_protocol_mismatch` | helper | 系统助手与当前 app 的版本不一致 | 重新安装 app | — |
| `permission_denied` | helper | 系统没有授予 app 这项操作所需的权限 | 在系统设置里授权后重试 | `open_permissions` |
<!-- END:error-codes -->
