# Troubleshooting

[简体中文](troubleshooting.md) · [Documentation index](README.en.md)

Every failure in the app carries a stable error code. The interface shows that code's reason and next step; this page says where the logs are and how to read them, lists troubleshooting steps by component, and ends with the table of every code. The codes come from `protocol/errors/errors.json`; how each layer passes them is in [protocol/errors/README.md](../protocol/errors/README.md).

## Where the logs are

The **app data directory** below is the shell's support directory:

| Platform | App data directory | Backend state directory | Page log directory |
|---|---|---|---|
| macOS | `~/Library/Application Support/local.agenticcomplex.companion` | `~/Library/Application Support/AgenticComplex/agentd` | `~/Library/Logs/AgenticComplex` |
| Windows | `%APPDATA%\local.agenticcomplex.companion` | `%LOCALAPPDATA%\Agentic Complex\agentd` | `%LOCALAPPDATA%\Agentic Complex\Logs` |

config.json lives in the app data directory; its `support_dir` and `agentd_state_dir` move the first two directories elsewhere, and with another `support_dir` the page log moves to `<app data directory>/logs`. The Dev Console uses directories of its own; see [Development](development.en.md).

In `<app data directory>/logs/`:

| File | Written by | Content |
|---|---|---|
| `companion.log` | shell | The shell's log: child processes starting and stopping, the link to the Operator view, bridge ops |
| `agentd.log` | backend (agentd) | agentd's stdout and stderr |
| `avatar.log` | Operator view | The Operator view's output; before a non-zero exit its last line is `error: <code>: <detail>` |
| `helper.log` | platform helper | The helper's stderr |
| `services.log` | shell | External services (voice, motion, motion capture, model API): ssh forwarding and local commands |
| `error.jsonl` | shell | Every error the shell sees, one per line, in the format below |
| `agentd-error.jsonl` | agentd | Every error agentd sees, in the same format |
| `crashes/` | shell | Dumps (`.dmp`) of a crash of the shell or its display processes; the newest 3 are kept and none is uploaded. They hold part of the memory at the crash, so think before you send one |

The page log directory holds `ui.log`, the web panel's log. The backend state directory holds `agentd.sqlite` (conversations, memory, trace events); the local voice engine writes `gsv_cpp/logs/server.out` and `gsv_cpp/logs/sidecar.out` there, and Breeze `breeze_cpp/logs/server.out`. A log over 20 MiB is renamed `<name>.1` (replacing the previous one) and a new file starts.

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
| `detail` | Optional raw detail (exception, exit cause, the Operator view's `error:` line), at most 500 characters |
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

**Settings › 关于 › 复制诊断信息** (copy diagnostics) puts plain text on the clipboard: version and build, platform, the state of each child process (agentd, the Operator view, external services), the count and latest time of each code in `error.jsonl`, and the number of error lines in `companion.log` and `agentd.log`, and the file names of the crash dumps, if any. It holds no conversation text or memory. Attach it to an issue together with excerpts of the relevant logs. The 日志目录 row beside it opens `<app data directory>/logs`; that row shows only in developer mode, so turn on 开发者模式 in the same group first.

## Troubleshooting by component

### Character packages and the picture

- No character, text only: a build from source has no Operator view; that is expected (see [Contributing](../CONTRIBUTING.md)). In a release, read the last `error: <code>: <detail>` line of `avatar.log`, then `host_exit` in `error.jsonl`.
- Codes such as `pack_*`, `invalid_*` and `missing_*` mean the package itself is incomplete or malformed: import it again in the import pane of the 角色 page; if it still fails, use a complete package.
- `gpu_unavailable`: update the graphics driver; on Windows the Operator view needs a driver with Vulkan.
- When the live preview fails (`preview_*`), retry first; for `preview_adapter_mismatch`, assign the app one GPU in the system's graphics settings.
- A failed character switch (`switch_failed`) has the `message` `<from> -> <to> <code>`; look that code up below.

### Conversation and models

- A failed turn leaves a `<source> turn failed: …` line in `agentd-error.jsonl` with a code: the class of the model service's error (`quota_exhausted` balance or quota used up, `rate_limited`, `provider_overloaded`, `provider_error` internal error, `auth_expired`, `access_denied`, `context_too_long`, `model_unavailable`, `request_rejected`, `refusal`), or `timeout`, `network`, `cli_exit_<n>`, `unknown` and others. Services put the same class under different HTTP statuses (an empty balance is 402 at DeepSeek and 429 at OpenAI, Kimi and Zhipu), so the error text decides the class and the status only when the text is not recognized.
- Open **Settings › AI Engine** and press 重新检测 (re-check) to see which step it stops at; an expired login or a missing model is fixed there. With the Pi AI Engine, its 模型 section has 测试连接 (test connection).
- `network`: check the network and **Settings › General › Network**. `rate_limited`, `provider_overloaded`, `provider_error`: wait and try again; `quota_exhausted`: top up or check the model account's quota with the service; the app's own daily caps are in **Settings › AI Engine › 用量上限**.
- The backend does not answer (the interface says the backend is disconnected): read the last lines of `agentd.log` and `agentd_exit` in `error.jsonl`. In developer mode, **Settings › 关于 › 后台服务** has 重启后台服务 (restart backend).
- To see what the character was given and which tools it called in a turn, read `trace_events` as above.

### Voice

- `speech_failed`: a line got no audio. Read the voice state in **Features › Voice**; with an external voice service, press 测试连接 there to see whether it answers.
- `tts_token_missing`: the voice service has an address but no token; enter it in the same place.
- The local voice engines write to `breeze_cpp/logs/server.out` (Breeze; emptied at the next start once over 1 MiB) and `gsv_cpp/logs/` (the built-in GPT-SoVITS) in the backend state directory; connections to an external voice service (ssh forwarding, local command) go to `services.log`. Deploying one is in [Deploying the voice service](guides/tts-deploy.en.md).
- With Breeze, the voice state's reason codes (`connections.tts.reason` in `/diag/state`, shown in the UI as "不支持: …" or "启动失败: …") and what to do:
  - `not_configured:breeze_cpp` (Breeze voice engine isn't set up properly): the app has no `voice.breeze` component.
  - `breeze_model_absent` (No Breeze voice model yet): download or import one in Features › Voice. A model is never downloaded by itself.
  - Model download failed: the reason is shown in **Features › Voice** and is not a voice reason code. `download` means the file did not arrive whole, and pressing download again resumes from what is on disk; `disk_space` means too little free disk space; `error:<exception type>` is any other error, the exception's type name after the colon.
  - `sha_mismatch`: after the download the sha256 is computed once and differs from the catalog's, and the file has been deleted. Download again; if it still differs, switch the download source `voice_model_source` in settings to the other one. An imported `.gguf` is not checked.
  - Not enough memory: there is no reason code of its own. When the model does not fit in memory or graphics memory `breeze-server` exits, and the reason is `engine_failed:server_exited: <exit code>`, or `engine_failed:crash_loop: …` after 5 crashes in a row (shown as "Voice engine error"); `breeze_cpp/logs/server.out` has the detail. Choose a smaller model in **Features › Voice**, where each model shows its estimated memory. On Windows, while local motion generation runs, a card with at most 8.5 GiB unloads Breeze's model first; lines in that time wait for it to come back, and fail as `engine_not_ready` if it does not.
  - `unsupported:no_reference` (This Operator has no reference audio yet): the character package has no reference clip in this voice's language and the user uploaded none. For Breeze, upload one in the voice tab of the character page; the built-in GPT-SoVITS uses the package's clips only, so switch to Breeze.
  - `unsupported:language_unsupported` (Breeze can't speak this language yet): Breeze speaks `zh` and `en` only, so a Japanese voice does not work. Switch to GPT-SoVITS in **Features › Voice**.

### System permissions

- `permission_denied`: the system has not granted a permission; the `message` names it. **Settings › Privacy & Data › 系统权限** shows each one; grant it in the system settings as the row says.
- `helper_exit`, `helper_protocol_mismatch`: read `helper.log`; the latter means the helper and the app are different versions, so reinstall the app.
- When screen awareness reads no window, look for `blacklist_unreadable` in `agentd-error.jsonl`: while the exclusion list cannot be read every window is hidden. Save the list again under **Features › Screen Awareness** (Excluded Apps and Sites).

### Pages and the shell

- `page_exception`: a page threw; the `message` carries the route and `detail` the failing component or source position. Switch to another page and back; if it repeats, copy diagnostics and open an issue.
- `op_failed`: an op a page called failed; the `message` is `<op> <code>`.
- `host_message_rejected`: the Operator view sent a message against the protocol and the shell dropped it; once in a while is harmless.
- `crash_loop`: a child process crashed 5 times within 300 seconds, and the shell now restarts it once a minute; if it stays down, read its log, then reopen the app.

## Error codes

The Fix column lists the action ids the interface offers for the code (their labels are in `actions` of `protocol/errors/errors.json`). Reasons and next steps are the Chinese text the app shows. `cli_exit_<n>` stands for every code that starts with `cli_exit_`. The table is written by `python3 -I protocol/tools/gen_errors.py --write` from `protocol/errors/errors.json`; do not edit it by hand.

<!-- BEGIN:error-codes -->
| Code | Component | Reason | Next step | Fix |
|---|---|---|---|---|
| `switching` | renderer | 另一次角色切换还没有完成 | 等当前切换结束后再试 | — |
| `load_failed` | renderer | 角色画面没能载入这个角色 | 查看日志里的详情；反复出现时重新导入这个角色包 | `reveal_logs`, `open_import` |
| `pack_rejected` | renderer | 角色包没有通过角色画面的检查 | 重新导入这个角色包 | `open_import` |
| `pack_frame_missing` | renderer | 角色包缺少渲染数据文件 | 重新导入这个角色包 | `open_import` |
| `pack_clip_missing` | renderer | 角色包缺少它要用的动作文件 | 重新导入这个角色包 | `open_import` |
| `expression_mapping_unadaptable` | renderer | 角色包的表情设置与当前版本的 app 不兼容 | 更新 app，或重新导入这个角色包 | `open_import` |
| `gpu_unavailable` | renderer | 这台电脑的显卡现在无法运行角色画面 | 更新系统和显卡驱动后重新打开 app；仍不行时复制诊断信息 | `copy_diagnostics` |
| `host_exit` | renderer | 角色画面意外退出 | 查看日志；app 会自动重启它 | `reveal_logs` |
| `startup_timeout` | renderer | 角色画面没有在限定时间内完成启动 | 重新打开 app；仍失败时查看日志 | `reveal_logs` |
| `unknown_character` | library | 角色库里没有这个角色 | 重新导入这个角色包 | `open_import` |
| `catalog_character_identity_mismatch` | library | 角色库条目指向的是另一个角色的包 | 重新导入这个角色包 | `open_import` |
| `missing_or_escaping_file` | library | 角色包缺少文件，或有文件指向包外 | 重新导入这个角色包 | `open_import` |
| `invalid_persona_or_lore` | library | 角色包里的人设或设定资料已损坏 | 重新导入这个角色包 | `open_import` |
| `missing_character_definition` | library | 角色包缺少角色定义文件 | 换一个完整的角色包再导入 | `open_import` |
| `invalid_json` | library | 角色包里有文件内容损坏，无法读取 | 重新导入这个角色包 | `open_import` |
| `invalid_character_id` | library | 角色包里的角色标识写法不对，或已被另一个角色占用 | 换一个正确的角色包再导入 | `open_import` |
| `invalid_character_version` | library | 角色包的版本号无效 | 换一个正确的角色包再导入 | `open_import` |
| `missing_display_name` | library | 角色包缺少角色名 | 换一个正确的角色包再导入 | `open_import` |
| `character_definition_too_large` | library | 角色包的角色定义文件过大 | 换一个正确的角色包再导入 | `open_import` |
| `invalid_package` | library | 角色包内容损坏或格式不对 | 重新导入这个角色包 | `open_import` |
| `catalog_sync_unconfirmed` | library | 角色库变更已可见，但可能没有存到磁盘 | 再操作一次 | — |
| `upgrade_base_changed` | library | 升级时这个角色同时在别处被改动了，这次升级没有生效 | 再升级一次 | — |
| `runtime_symlink` | library | 角色包里有链接或快捷方式 | 换一个不含链接的角色包再导入 | `open_import` |
| `unsupported_package_file` | import | 所选文件不是角色包 | 选择角色包文件后重试 | `open_import` |
| `duplicate_character_in_selection` | import | 所选位置里有多个同一角色的包，只导入了其中一个 | 只选一个版本的包再导入 | `open_import` |
| `character_installed_requires_replace` | import | 已装有同一角色 | 打开「覆盖已安装版本」后再导入 | `open_import` |
| `same_version_different_content` | import | 与已装角色版本相同、内容不同 | 确认要替换时打开「覆盖已安装版本」后再导入 | `open_import` |
| `alias_collision` | import | 角色别名与已装角色冲突 | 先删除冲突的角色，或换一个角色包 | `open_import` |
| `unsupported_model` | import | 这个模型文件不能导入 | 看具体原因，修好或换一个模型文件后再导入 | `open_import` |
| `unsupported_base` | import | 这个角色不能给模型提供动作和光照 | 在「动作和光照取自」里换一个角色 | `open_import` |
| `missing_base` | import | 给模型提供动作和光照的角色不在角色库里 | 先导入那个角色包，或换一个角色 | `open_import` |
| `unsupported_archive` | import | 只支持 ZIP 压缩包，或这个 ZIP 已损坏 | 请先解压，再选整个文件夹；压缩包可能已损坏，请重新下载或重新打包 | `open_import` |
| `unsupported_texture` | import | 模型的贴图用不了：有一张读不出来、放在模型文件之外，或者贴图加起来太大 | 把贴图转成 PNG 并嵌进模型文件；太大时先缩小或合并贴图，再导入 | `open_import` |
| `plugin_not_archive` | import | 这个文件不是插件包，或已经损坏 | 选择 .acplugin 或 .zip 文件，或含 plugin.json 的文件夹 | — |
| `plugin_unsupported_kind` | import | 只能导入 .acplugin、.zip 文件或文件夹 | 重新选择 | — |
| `plugin_too_large` | import | 插件包超过 16 MB | 换一个更小的插件包，或联系插件作者 | — |
| `plugin_too_many_files` | import | 插件包里的文件超过 64 个 | 联系插件作者精简后再导入 | — |
| `plugin_has_link` | import | 插件包里有快捷方式或链接文件 | 去掉其中的链接后再导入 | — |
| `plugin_manifest_missing` | import | 插件包里没有 plugin.json，或 plugin.json 读不出 | 确认文件夹里直接放着 plugin.json | — |
| `plugin_invalid_id` | import | 插件的标识写法不对 | 联系插件作者修正 plugin.json 里的 id | — |
| `plugin_invalid_manifest` | import | plugin.json 里有一项写法不对 | 联系插件作者修正 | — |
| `preview_adapter_mismatch` | preview | 实时预览与本窗口不在同一块显卡上，画面无法共享 | 查看日志；在系统图形设置里给 app 指定同一块显卡后重试 | `reveal_logs` |
| `preview_first_frame_timeout` | preview | 实时预览没有按时送来第一帧画面 | 点击重试 | — |
| `preview_pack_load_failed` | preview | 实时预览没能载入这个角色包 | 重新导入这个角色包 | `open_import` |
| `preview_request_invalid` | preview | 实时预览收到了它不能执行的请求 | 重试；仍失败时查看日志 | `reveal_logs` |
| `preview_render_failed` | preview | 实时预览画这一帧时出错 | 点击重试；反复出现时查看日志 | `reveal_logs` |
| `preview_disconnected` | preview | 实时预览服务断开了 | 点击重试 | — |
| `preview_failed` | preview | 实时预览没有显示出来 | 重新打开实时预览；反复出现时重新导入这个角色包，仍失败时查看日志 | `open_import`, `reveal_logs` |
| `superseded` | shell | 这次请求已被之后的请求取代 | 无需处理 | — |
| `not_connected` | shell | 角色还没在桌面上运行 | 先让角色出现在桌面上，再试一次 | — |
| `connection_lost` | shell | app 与角色画面的连接中断了 | 稍后重试；app 会自动重连 | — |
| `switch_timeout` | shell | 角色画面没有在限定时间内完成角色切换 | 重试；仍失败时查看日志 | `reveal_logs` |
| `same_character` | shell | 当前已是这个角色 | 无需处理 | — |
| `wrong_character` | shell | 桌面上载入的是另一个角色 | 查看日志里所请求角色的失败原因 | `reveal_logs` |
| `pipe_in_use` | shell | 角色连接通道被另一个进程占用 | 退出其他正在运行的 app 后重新打开 | — |
| `link_start_failed` | shell | app 没能建立与角色画面的连接通道 | 重新打开 app；仍失败时查看日志 | `reveal_logs` |
| `crash_loop` | shell | 这个进程短时间内反复崩溃，现在隔一会儿自动再试一次 | 稍等它自己恢复；一直不好时查看日志或重新打开 app | `reveal_logs`, `copy_diagnostics` |
| `op_failed` | shell | 界面要求的一项操作没有完成 | 再试一次；反复出现时复制诊断信息 | `copy_diagnostics` |
| `host_message_rejected` | shell | 角色画面送来的一项内容 app 认不出，已跳过 | 无需处理；反复出现时复制诊断信息 | `copy_diagnostics` |
| `shell_exception` | shell | 应用内部出错了，刚才的操作可能没有完成 | 再试一次；反复出现时重新打开 app 并复制诊断信息 | `copy_diagnostics` |
| `shell_process_gone` | shell | 应用的一个画面进程意外退出，已自动恢复 | 无需处理；反复出现时复制诊断信息 | `copy_diagnostics` |
| `page_exception` | shell | 页面出错了，部分内容可能没有显示 | 切到别的页面再回来；反复出现时复制诊断信息 | `copy_diagnostics` |
| `switch_failed` | shell | 角色没有切换成功 | 换回之前的角色，或重新导入这个角色包后再切换 | `reveal_logs` |
| `import_failed` | shell | 角色包没有导入成功 | 检查文件是否完整后再导入一次；仍失败时打开详情复制诊断信息 | `open_import` |
| `config_unreadable` | shell | 设置文件读不出来，这次修改没有保存 | 在「设置」里点「打开配置文件」，改好内容后再试 | — |
| `write_failed` | shell | 没能写入设置文件，这次修改没有保存 | 关掉正在使用 config.json 的程序，再试一次 | — |
| `disk_full` | shell | 磁盘空间不足，这次修改没有保存 | 腾出一些空间后再试 | — |
| `no_state` | agentd | 后台服务尚未就绪 | 稍后重试 | — |
| `no_library` | agentd | 后台服务没有角色库 | 导入一个角色包 | `open_import` |
| `character_changed` | agentd | 角色状态已变更 | 刷新后重试 | — |
| `unknown_switch` | agentd | 后台服务找不到这次切换的记录 | 重新发起切换 | — |
| `commit_failed` | agentd | 后台服务没能完成角色切换 | 查看日志后重试 | `reveal_logs` |
| `internal_error` | agentd | 后台服务处理这项请求时出错 | 查看日志 | `restart_backend`, `copy_diagnostics` |
| `agentd_exit` | agentd | 后台服务意外退出 | 查看日志；app 通常会自动重启它，一直起不来时复制诊断信息 | `reveal_logs`, `copy_diagnostics` |
| `local_data_newer_version` | agentd | 本地数据来自更新版本的 app，当前版本无法读取 | 在「设置 › 隐私与数据」里「删除所有本地数据」，或装回更新版本的 app | `open_data_settings` |
| `no_disk_space` | agentd | 磁盘满了，后台服务启动不了 | 腾出一些空间，再重启后台服务 | `restart_backend` |
| `task_already_accepted` | agentd | 这项任务已被接受，不能再继续 | 在对话里把要做的事再说一次 | `open_tasks` |
| `delete_incomplete` | agentd | 模型文件没能全部删掉，可能有别的程序正打开着它 | 稍后再删一次；仍删不掉时重启 app 后再删 | — |
| `http_4xx` | agentd | 后台服务没有接受这项请求 | 检查填写的内容后重试；反复出现时复制诊断信息 | `copy_diagnostics` |
| `http_5xx` | agentd | 后台服务处理这项请求时出错 | 稍后重试；反复出现时重启后台服务 | `restart_backend`, `copy_diagnostics` |
| `speech_failed` | agentd | 这句回复没有合成出声音 | 重新测试语音服务；仍不行时到「设置 › 功能」里检查「语音合成」 | `retest_voice`, `open_voice_settings` |
| `tts_token_missing` | agentd | 语音服务填了地址，但还没有填令牌 | 在「功能」页填好语音服务的令牌 | `open_voice_settings` |
| `blacklist_pattern_invalid` | agentd | 排除名单里有一条窗口标题规则写法不对，或用了应用读不了的写法；修好之前角色看不到任何带标题的窗口 | 在「功能 › 屏幕感知」里改正这条规则（去掉开头的 (?i) 这类标志），出错的是哪一条写在错误详情里 | `open_exclude_list` |
| `blacklist_unreadable` | agentd | 排除名单读不出来，修好之前角色看不到任何窗口 | 在「功能 › 屏幕感知」里重新保存排除名单 | `open_exclude_list` |
| `timeout` | agentd | 这次请求等了太久仍无响应，已经超时 | 再试一次；反复出现时测试一下模型连接 | `retest_model` |
| `auth_expired` | provider | 对话用的模型账号登录已过期 | 在设置的「AI 引擎」页重新登录后再试 | `open_kernel`, `retest_model` |
| `credentials_rejected` | provider | 模型服务不接受当前的 API Key | 在设置的「AI 引擎」页检查或重新填写 API Key 后再试 | `open_kernel`, `retest_model` |
| `model_list_unavailable` | provider | 这个模型服务没有提供可用的模型列表 | 在设置的「AI 引擎」页直接填写模型 ID | `open_kernel` |
| `rate_limited` | provider | 向模型发得太频繁，被暂时限制了 | 等一会儿再发 | — |
| `network` | provider | 连不上需要的网络服务 | 检查网络和系统的代理设置后重试 | `retest_model` |
| `cli_exit_<n>` | agentd | 负责对话的程序意外退出了 | 再发一次；反复出现时在设置的「AI 引擎」页重新检测 | `open_kernel`, `reveal_logs` |
| `quota_exhausted` | provider | 模型账号余额不足或可用额度已经用完 | 去模型服务那边充值或换个账号，再到设置的「AI 引擎」页重新检测 | `open_kernel` |
| `refusal` | provider | 模型拒绝回答这次的内容 | 换个说法再试 | — |
| `tool_failed` | agentd | 角色这次用到的工具没有做成 | 检查相关的文件或操作后重试 | — |
| `provider_overloaded` | provider | 模型服务现在太忙，暂时接不了请求 | 过一会儿再试；一直这样可以在设置的「AI 引擎」页换个模型 | `open_kernel` |
| `provider_error` | provider | 模型服务那边出了错，这次请求没有完成 | 再试一次；反复出现时等模型服务恢复后再用 | `retest_model` |
| `access_denied` | provider | 当前模型账号没有权限用这个模型，或所在地区不受支持 | 在设置的「AI 引擎」页换个模型或账号 | `open_kernel` |
| `context_too_long` | provider | 这次发给模型的内容太长，超过了模型能读的上限 | 开一个新对话再试，或在设置的「AI 引擎」页换个能读更长内容的模型 | `open_kernel` |
| `model_unavailable` | provider | 模型服务找不到当前选的模型，它可能已经下线或改了名字 | 在设置的「AI 引擎」页重新选一个模型 | `open_kernel` |
| `request_rejected` | provider | 模型服务不接受这次请求的内容或参数 | 再试一次；反复出现时在设置的「AI 引擎」页换个模型 | `open_kernel` |
| `model_tools_unsupported` | provider | 当前选的模型不支持工具调用，角色没法用它 | 在设置的「AI 引擎」页换一个支持工具调用的模型 | `open_kernel` |
| `local_model_offline` | provider | 本机的模型服务没有运行 | 先启动它（如 Ollama、LM Studio），再到设置的「AI 引擎」页重新测试连接 | `retest_model` |
| `context_window_too_small` | provider | 这个模型一次能读的内容太少，角色设定和工具说明没有送全 | 在 Ollama 的设置里把上下文长度（Context length）调到 16384 或更大，再到设置的「AI 引擎」页重新测试连接 | `retest_model` |
| `no_llm` | agentd | 还没有可用的对话模型 | 在设置的「AI 引擎」页登录账号或配置模型后再试 | `open_kernel`, `retest_model` |
| `select_model` | agentd | 还没有选好对话用的模型 | 在设置的「AI 引擎」页选好模型后再试 | `open_kernel` |
| `run_timeout` | agentd | 这件事做得太久，已被停下 | 再试一次；事情较大时分成几步让角色做 | — |
| `run_busy` | agentd | 角色还在处理上一件事 | 等当前回复结束，或先停下它再发 | — |
| `runner_disconnected` | agentd | 负责对话的程序中途断开了 | 再发一次；反复出现时重启后台服务 | `restart_backend` |
| `restarted_mid_reply` | agentd | 回复写到一半时程序重新启动了，这条回复没有写完 | 点「重试」再发一次 | — |
| `runner_not_running` | agentd | 负责对话的程序没有在运行 | 在设置的「AI 引擎」页重新检测；仍不行时重启后台服务 | `open_kernel`, `restart_backend` |
| `sdk_startup_timeout` | agentd | 负责对话的程序没有按时启动 | 在设置的「AI 引擎」页重新检测后再试 | `open_kernel` |
| `sdk_unavailable` | agentd | 负责对话的程序缺少需要的部分 | 在设置的「AI 引擎」页重新检测；仍不行时重新安装 | `open_kernel` |
| `pi_runtime_unavailable` | agentd | 内置的对话程序没能启动 | 在设置的「AI 引擎」页重新检测后再试 | `open_kernel`, `reveal_logs` |
| `tool_unavailable` | agentd | 角色想用的工具现在用不了 | 再发一次；反复出现时复制诊断信息 | `copy_diagnostics` |
| `unknown_tool` | agentd | 角色想用一个不存在的工具 | 再发一次；反复出现时复制诊断信息 | `copy_diagnostics` |
| `frame_too_large` | agentd | 这次要传给模型的内容太大，没能送出 | 缩短内容或少带几个文件后再试 | — |
| `plugin_invalid_setting` | agentd | 这个设置值插件不接受 | 重新选择或输入 | — |
| `helper_exit` | helper | 系统助手进程意外退出 | 查看日志；app 会自动重启它，一直不好时重新打开 app | `reveal_logs` |
| `helper_protocol_mismatch` | helper | 系统助手与当前 app 的版本不一致 | 重新安装 app | — |
| `permission_denied` | helper | 系统没有授予 app 这项操作所需的权限 | 在系统设置里授权后重试；在 Windows 上，如果目标窗口是以管理员身份运行的也会这样，请以管理员身份运行本应用，或换一个窗口 | `open_permissions` |
<!-- END:error-codes -->
