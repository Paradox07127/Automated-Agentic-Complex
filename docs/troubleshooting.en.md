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
| `services.log` | shell | External services (voice, motion, motion capture, model API): local commands |
| `error.jsonl` | shell | Every error the shell sees, one per line, in the format below |
| `agentd-error.jsonl` | agentd | Every error agentd sees, in the same format |
| `crashes/` | shell | Dumps (`.dmp`) of a crash of the shell or its display processes; the newest 3 are kept and none is uploaded. They hold part of the memory at the crash, so think before you send one |

The page log directory holds `ui.log`, the web panel's log. The backend state directory holds `agentd.sqlite` (conversations, memory, trace events); the local voice engine writes `gsv_cpp/logs/server.out` and `gsv_cpp/logs/sidecar.out` there, and Breeze `breeze_cpp/logs/server.out`. A log over 20 MiB is renamed `<name>.1` (replacing the previous one) and a new file starts.

With **Settings › About › Developer Mode** on, the log tab of the Diagnostics page shows these files.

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

**Settings › About › Copy Diagnostic Info** puts plain text on the clipboard: version and build, platform, the state of each child process (agentd, the Operator view, external services), the count and latest time of each code in `error.jsonl` and `agentd-error.jsonl`, and the file names of the crash dumps, if any. It holds no conversation text or memory. Attach it to an issue together with excerpts of the relevant logs. The 日志目录 row beside it opens `<app data directory>/logs`; that row shows only in developer mode, so turn on 开发者模式 in the same group first.

## Troubleshooting by component

### Character packages and the picture

- No character, text only: a build from source has no Operator view; that is expected (see [Contributing](../CONTRIBUTING.md)). In a release, read the last `error: <code>: <detail>` line of `avatar.log`, then `host_exit` in `error.jsonl`.
- Codes such as `pack_*`, `invalid_*` and `missing_*` mean the package itself is incomplete or malformed: import it again in the import pane of the Operator page; if it still fails, use a complete package.
- `gpu_unavailable`: update the graphics driver; on Windows the Operator view needs a driver with Vulkan.
- When the live preview fails (`preview_*`), retry first; for `preview_adapter_mismatch`, assign the app one GPU in the system's graphics settings.
- A failed character switch (`switch_failed`) has the `message` `<from> -> <to> <code>`; look that code up below.

### Conversation and models

- A failed turn leaves a `<source> turn failed: …` line in `agentd-error.jsonl` with a code: the class of the model service's error (`quota_exhausted` balance or quota used up, `rate_limited`, `provider_overloaded`, `provider_error` internal error, `auth_expired`, `access_denied`, `context_too_long`, `model_unavailable`, `request_rejected`, `refusal`), or `timeout`, `network`, `cli_exit_<n>`, `unknown` and others. Services put the same class under different HTTP statuses (an empty balance is 402 at DeepSeek and 429 at OpenAI, Kimi and Zhipu), so the error text decides the class and the status only when the text is not recognized.
- Open **Settings › AI Engine** and press Check Again to see which step it stops at; an expired login or a missing model is fixed there. With the Pi AI Engine, its Model section has Test Connection.
- `network`: check the network and **Settings › General › Network**. `rate_limited`, `provider_overloaded`, `provider_error`: wait and try again; `quota_exhausted`: top up or check the model account's quota with the service; the app's own daily caps are in **Settings › AI Engine › Usage Limit**.
- The backend does not answer (the interface says “Background service didn’t come back”): read the last lines of `agentd.log` and `agentd_exit` in `error.jsonl`. The Diagnostics page has Restart Background Service.
- To see what the character was given and which tools it called in a turn, read `trace_events` as above.

### Voice

- `speech_failed`: a line got no audio. Read the voice state in **Features › Voice**; with an external voice service, press Test Connection there to see whether it answers.
- `tts_token_missing`: the voice service has an address but no token; enter it in the same place.
- The local voice engines write to `breeze_cpp/logs/server.out` (Breeze; emptied at the next start once over 1 MiB) and `gsv_cpp/logs/` (the built-in GPT-SoVITS) in the backend state directory; the local command of an external voice service goes to `services.log`. Deploying one is in [Deploying the voice service](guides/tts-deploy.en.md).
- With Breeze, the voice state's reason codes (`connections.tts.reason` in `/diag/state`, shown in the UI as "Not supported: …" or "Failed to start: …") and what to do:
  - `not_configured:breeze_cpp` (Breeze voice engine isn't set up properly): the app has no `voice.breeze` component.
  - `breeze_model_absent` (No Breeze voice model yet): download or import one in Features › Voice. A model is never downloaded by itself.
  - Model download failed: the reason is shown in **Features › Voice** and is not a voice reason code. `download` means the file did not arrive whole, and pressing download again resumes from what is on disk; `disk_space` means too little free disk space; `error:<exception type>` is any other error, the exception's type name after the colon.
  - `sha_mismatch`: after the download the sha256 is computed once and differs from the catalog's, and the file has been deleted. Download again; if it still differs, switch the download source `voice_model_source` in settings to the other one. An imported `.gguf` is not checked.
  - Not enough memory: there is no reason code of its own. When the model does not fit in memory or graphics memory `breeze-server` exits, and the reason is `engine_failed:server_exited: <exit code>`, or `engine_failed:crash_loop: …` after 5 crashes in a row (shown as "Voice engine error"); `breeze_cpp/logs/server.out` has the detail. Choose a smaller model in **Features › Voice**, where each model shows its estimated memory. On Windows, while local motion generation runs, a card with at most 8.5 GiB unloads Breeze's model first; lines in that time wait for it to come back, and fail as `engine_not_ready` if it does not.
  - `unsupported:no_reference` (This Operator has no reference audio yet): the character package has no reference clip in this voice's language and the user uploaded none. For Breeze, upload one in the voice tab of the character page; the built-in GPT-SoVITS uses the package's clips only, so switch to Breeze.
  - `unsupported:language_unsupported` (Breeze can't speak this language yet): Breeze speaks `zh` and `en` only, so a Japanese voice does not work. Switch to GPT-SoVITS in **Features › Voice**.

### System permissions

- `permission_denied`: the system has not granted a permission; the `message` names it. **Settings › Privacy & Data › System Permissions** shows each one; grant it in the system settings as the row says.
- `helper_exit`, `helper_protocol_mismatch`: read `helper.log`; the latter means the helper and the app are different versions, so reinstall the app.
- When screen awareness reads no window, look for `blacklist_unreadable` in `agentd-error.jsonl`: while the exclusion list cannot be read every window is hidden. Save the list again under **Features › Screen Awareness** (Excluded Apps and Sites).

### Pages and the shell

- `page_exception`: a page threw; the `message` carries the route and `detail` the failing component or source position. Switch to another page and back; if it repeats, copy diagnostics and open an issue.
- `op_failed`: an op a page called failed; the `message` is `<op> <code>`.
- `host_message_rejected`: the Operator view sent a message against the protocol and the shell dropped it; once in a while is harmless.
- `crash_loop`: a child process crashed 5 times within 300 seconds, and the shell now restarts it once a minute; if it stays down, read its log, then reopen the app.

## Error codes

The Fix column lists the actions the interface offers for the code. `cli_exit_<n>` stands for every code that starts with `cli_exit_`. The table is written by `python3 -I protocol/tools/gen_errors.py --write` from `protocol/errors/errors.json` and `protocol/i18n/en/`; do not edit it by hand.

<!-- BEGIN:error-codes -->
| Code | Component | Reason | Next step | Fix |
|---|---|---|---|---|
| `switching` | renderer | Another Operator switch hasn’t finished yet | Try again after the current switch finishes | — |
| `load_failed` | renderer | The Operator view couldn’t load this Operator | Check the details in the log; if it keeps happening, re-import this Operator pack | Open log folder, Import Operator pack |
| `pack_rejected` | renderer | The Operator pack didn’t pass the Operator view’s checks | Re-import this Operator pack | Import Operator pack |
| `pack_frame_missing` | renderer | The Operator pack is missing its render data file | Re-import this Operator pack | Import Operator pack |
| `pack_clip_missing` | renderer | The Operator pack is missing a motion file it needs | Re-import this Operator pack | Import Operator pack |
| `expression_mapping_unadaptable` | renderer | The Operator pack’s expression settings don’t work with this version of the app | Update the app, or re-import this Operator pack | Import Operator pack |
| `gpu_unavailable` | renderer | This computer’s graphics card can’t run the Operator view right now | Update the system and graphics driver, then reopen the app; if it still fails, copy the diagnostics | Copy diagnostics |
| `host_exit` | renderer | The Operator view quit unexpectedly | Check the log; the app restarts it automatically | Open log folder |
| `startup_timeout` | renderer | The Operator view didn’t finish starting in time | Reopen the app; if it still fails, check the log | Open log folder |
| `unknown_character` | library | This Operator isn’t in the Operator library | Re-import this Operator pack | Import Operator pack |
| `catalog_character_identity_mismatch` | library | The Operator library entry points to another Operator’s pack | Re-import this Operator pack | Import Operator pack |
| `missing_or_escaping_file` | library | The Operator pack is missing files, or a file points outside the pack | Re-import this Operator pack | Import Operator pack |
| `invalid_persona_or_lore` | library | The persona or background data in the Operator pack is damaged | Re-import this Operator pack | Import Operator pack |
| `missing_character_definition` | library | The Operator pack is missing its character definition file | Import a complete Operator pack instead | Import Operator pack |
| `invalid_json` | library | A file in the Operator pack is damaged and can’t be read | Re-import this Operator pack | Import Operator pack |
| `invalid_character_id` | library | The Operator pack’s Operator identifier is malformed or already used by another Operator | Import a valid Operator pack instead | Import Operator pack |
| `invalid_character_version` | library | The Operator pack’s version number is invalid | Import a valid Operator pack instead | Import Operator pack |
| `missing_display_name` | library | The Operator pack is missing the Operator’s name | Import a valid Operator pack instead | Import Operator pack |
| `character_definition_too_large` | library | The Operator pack’s character definition file is too large | Import a valid Operator pack instead | Import Operator pack |
| `invalid_package` | library | The Operator pack is damaged or in the wrong format | Re-import this Operator pack | Import Operator pack |
| `catalog_sync_unconfirmed` | library | The Operator library change is visible, but it may not have been saved to disk | Try again | — |
| `nothing_to_undo` | library | There is no Operator Pack change to undo | A change can be undone for 7 days, until the next one | — |
| `upgrade_base_changed` | library | This Operator was changed elsewhere during the upgrade, so the upgrade didn’t take effect | Upgrade again | — |
| `runtime_symlink` | library | The Operator pack contains links or shortcuts | Import an Operator pack without links instead | Import Operator pack |
| `unsupported_package_file` | import | The selected file isn’t an Operator pack | Select an Operator pack file and try again | Import Operator pack |
| `duplicate_character_in_selection` | import | The selection has several packs of the same Operator; only one of them was imported | Select only one version of the pack, then import | Import Operator pack |
| `character_installed_requires_replace` | import | This Operator is already installed | Turn on Replace Installed Version, then import | Import Operator pack |
| `same_version_different_content` | import | Same version as the installed Operator, but with different content | To replace it, turn on Replace Installed Version, then import | Import Operator pack |
| `alias_collision` | import | The Operator’s alias conflicts with an installed Operator | Delete the conflicting Operator first, or use another Operator pack | Import Operator pack |
| `unsupported_model` | import | This model file can’t be imported | Check the exact reason, fix the file or choose another one, then import again | Import Operator pack |
| `unsupported_base` | import | This Operator can’t lend its motions and lighting to the model | Choose another Operator for motions and lighting | Import Operator pack |
| `missing_base` | import | The Operator that lends the model its motions and lighting isn’t in the library | Import that Operator pack first, or choose another Operator | Import Operator pack |
| `unsupported_archive` | import | Only ZIP archives are supported, or this ZIP is damaged | Unpack it first, then select the whole folder; if the archive is damaged, download it again or re-pack it | Import Operator pack |
| `unsupported_texture` | import | The model’s textures can’t be used: one can’t be read, one is outside the model file, or together they are too large | Convert the textures to PNG and embed them in the model file; if they are too large, shrink or merge them first, then import again | Import Operator pack |
| `plugin_not_archive` | import | This file isn’t a plug-in package, or it’s damaged | Select an .acplugin or .zip file, or a folder that contains plugin.json | — |
| `plugin_unsupported_kind` | import | Only .acplugin and .zip files or folders can be imported | Select again | — |
| `plugin_too_large` | import | The plug-in package is larger than 16 MB | Use a smaller plug-in package, or contact the plug-in’s author | — |
| `plugin_too_many_files` | import | The plug-in package has more than 64 files | Ask the plug-in’s author to trim it, then import again | — |
| `plugin_has_link` | import | The plug-in package contains shortcuts or links | Remove the links, then import again | — |
| `plugin_manifest_missing` | import | The plug-in package has no plugin.json, or plugin.json can’t be read | Make sure plugin.json sits directly in the folder | — |
| `plugin_invalid_id` | import | The plug-in’s identifier isn’t written correctly | Ask the plug-in’s author to fix the id in plugin.json | — |
| `plugin_invalid_manifest` | import | An entry in plugin.json isn’t written correctly | Ask the plug-in’s author to fix it | — |
| `preview_adapter_mismatch` | preview | The live preview isn’t on the same graphics card as this window, so the image can’t be shared | Check the log; set the app to one graphics card in the system graphics settings, then try again | Open log folder |
| `preview_first_frame_timeout` | preview | The live preview didn’t send its first frame in time | Click Retry | — |
| `preview_pack_load_failed` | preview | The live preview couldn’t load this Operator pack | Re-import this Operator pack | Import Operator pack |
| `preview_request_invalid` | preview | The live preview received a request it can’t carry out | Try again; if it still fails, check the log | Open log folder |
| `preview_render_failed` | preview | The live preview hit an error while drawing this frame | Click Retry; if it keeps happening, check the log | Open log folder |
| `preview_disconnected` | preview | The live preview service disconnected | Click Retry | — |
| `preview_failed` | preview | The live preview failed to display | Open the live preview again; if it keeps happening, re-import this Operator pack, and if it still fails, check the log | Import Operator pack, Open log folder |
| `superseded` | shell | This request was replaced by a later one | No action needed | — |
| `not_connected` | shell | The Operator isn’t running on the desktop yet | Bring the Operator onto the desktop first, then try again | — |
| `connection_lost` | shell | The app lost its connection to the Operator view | Try again later; the app reconnects automatically | — |
| `switch_timeout` | shell | The Operator view didn’t finish switching Operators in time | Try again; if it still fails, check the log | Open log folder |
| `same_character` | shell | This Operator is already the current one | No action needed | — |
| `wrong_character` | shell | A different Operator is loaded on the desktop | Check the log for why the requested Operator failed | Open log folder |
| `pipe_in_use` | shell | The Operator connection channel is in use by another process | Quit other running copies of the app, then reopen it | — |
| `link_start_failed` | shell | The app couldn’t set up its connection channel to the Operator view | Reopen the app; if it still fails, check the log | Open log folder |
| `crash_loop` | shell | This process keeps crashing; it now tries again by itself every so often | Wait a moment for it to recover; if the issue persists, check the log or reopen the app | Open log folder, Copy diagnostics |
| `op_failed` | shell | An action the window asked for didn’t finish | Try again; if it keeps happening, copy the diagnostics | Copy diagnostics |
| `host_message_rejected` | shell | The app didn’t recognize something the Operator view sent, so it skipped it | Nothing to do; if it keeps happening, copy the diagnostics | Copy diagnostics |
| `shell_exception` | shell | Something went wrong inside the app; the last action may not have finished | Try again; if it keeps happening, reopen the app and copy the diagnostics | Copy diagnostics |
| `shell_process_gone` | shell | One of the app’s display processes quit unexpectedly and was restarted | Nothing to do; if it keeps happening, copy the diagnostics | Copy diagnostics |
| `page_exception` | shell | Something went wrong on this page; some content may be missing | Switch to another page and come back; if it keeps happening, copy the diagnostics | Copy diagnostics |
| `switch_failed` | shell | The Operator didn’t switch | Switch back to the previous Operator, or re-import this Operator pack and switch again | Open log folder |
| `role_not_saved` | shell | The chosen Operator couldn’t be saved, so nothing was switched | Check the free disk space, then try again | — |
| `import_failed` | shell | The Operator pack wasn’t imported | Check that the file is complete and import it again; if it still fails, open the details and copy the diagnostics | Import Operator pack |
| `config_unreadable` | shell | The settings file can’t be read, so this change wasn’t saved | Click Open Config File in Settings, correct the file, then try again | — |
| `write_failed` | shell | The settings file couldn’t be written, so this change wasn’t saved | Close any program that is using config.json, then try again | — |
| `disk_full` | shell | The disk is full, so this change wasn’t saved | Free up some space, then try again | — |
| `no_state` | agentd | The background service isn’t ready yet | Try again later | — |
| `no_library` | agentd | The background service has no Operator library | Import an Operator pack | Import Operator pack |
| `character_changed` | agentd | The Operator’s state has changed | Refresh and try again | — |
| `unknown_switch` | agentd | The background service can’t find a record of this switch | Start the switch again | — |
| `commit_failed` | agentd | The background service couldn’t finish switching Operators | Check the log, then try again | Open log folder |
| `internal_error` | agentd | The background service hit an error while handling this request | Check the log | Open Diagnostics, Open log folder, Copy diagnostics |
| `agentd_exit` | agentd | The background service quit unexpectedly | Check the log; the app usually restarts it by itself, and if it never comes back, copy the diagnostics | Open log folder, Copy diagnostics |
| `local_data_newer_version` | agentd | Local data comes from a newer version of the app, which this version can’t read | Use Delete All Local Data in Settings › Privacy & Data, or reinstall the newer version of the app | Open data settings |
| `no_disk_space` | agentd | The disk is full, so the background service can’t start | Free up some space, then restart the background service | Open Diagnostics |
| `task_already_accepted` | agentd | This task has already been accepted and can’t continue | Ask again in the conversation | Open tasks |
| `delete_incomplete` | agentd | Some model files couldn’t be deleted; another program may have them open | Delete again in a moment; if it still fails, restart the app and delete again | — |
| `http_4xx` | agentd | The background service didn’t accept this request | Check what you entered and try again; if it keeps happening, copy the diagnostics | Copy diagnostics |
| `http_5xx` | agentd | The background service hit an error with this request | Try again later; if it keeps happening, restart the background service | Open Diagnostics, Copy diagnostics |
| `speech_failed` | agentd | This reply couldn’t be turned into speech | Test the voice service again; if it still fails, check Voice Synthesis in Features | Test voice service again, Open Voice Synthesis settings |
| `tts_token_missing` | agentd | The voice service has an address but no token yet | Enter the voice service token in Features | Open Voice Synthesis settings |
| `blacklist_pattern_invalid` | agentd | A window-title rule in the exclude list is invalid or written in a form the app can’t read; until it is fixed, the Operator cannot see any titled window | Fix this rule in Features › Screen Awareness (remove a leading flag such as (?i)); the error details name the rule | Open exclusion list |
| `blacklist_unreadable` | agentd | The exclude list can’t be read; until it’s fixed, the Operator sees no windows | Save the exclude list again in Features › Screen Awareness | Open exclusion list |
| `timeout` | agentd | This request waited too long without a reply and timed out | Try again; if it keeps happening, test the model connection | Test model connection again |
| `auth_expired` | provider | The sign-in of the model account used for chat has expired | Sign in again in Settings › AI Engine, then try again | Open AI Engine settings, Test model connection again |
| `credentials_rejected` | provider | The model service doesn’t accept the current API Key | Check or re-enter the API Key in Settings › AI Engine, then try again | Open AI Engine settings, Test model connection again |
| `model_list_unavailable` | provider | This model service gave no usable model list | Enter the model ID yourself in Settings › AI Engine | Open AI Engine settings |
| `rate_limited` | provider | Too many messages were sent to the model; it’s limited for now | Wait a moment, then send again | — |
| `network` | provider | Unable to connect to the required network service | Check the network and the system proxy settings, then try again | Test model connection again |
| `cli_exit_<n>` | agentd | The program that runs the chat quit unexpectedly | Send again; if it keeps happening, check again in Settings › AI Engine | Open AI Engine settings, Open log folder |
| `quota_exhausted` | provider | The model account is out of balance or has used up its quota | Top up or switch accounts with the model service, then check again in Settings › AI Engine | Open AI Engine settings |
| `refusal` | provider | The model declined to answer this | Try saying it another way | — |
| `tool_failed` | agentd | A tool used by the Operator failed | Check the related files or action, then try again | — |
| `provider_overloaded` | provider | The model service is too busy to take requests right now | Try again in a while; if it keeps happening, switch models in Settings › AI Engine | Open AI Engine settings |
| `provider_error` | provider | The model service ran into an error and didn’t finish this request | Try again; if it keeps happening, wait until the model service recovers | Test model connection again |
| `access_denied` | provider | This model account can’t use this model, or your region isn’t supported | Switch to another model or account in Settings › AI Engine | Open AI Engine settings |
| `context_too_long` | provider | This request is too long for the model to read | Start a new conversation, or switch to a model that reads longer content in Settings › AI Engine | Open AI Engine settings |
| `model_unavailable` | provider | The model service can’t find the selected model; it may have been retired or renamed | Pick a model again in Settings › AI Engine | Open AI Engine settings |
| `request_rejected` | provider | The model service didn’t accept the content or settings of this request | Try again; if it keeps happening, switch models in Settings › AI Engine | Open AI Engine settings |
| `model_tools_unsupported` | provider | The selected model doesn’t support tool calls, so the character can’t use it | Switch to a model that supports tool calls in Settings › AI Engine | Open AI Engine settings |
| `local_model_offline` | provider | The model service on this computer isn’t running | Start it (for example Ollama or LM Studio), then test the connection again in Settings › AI Engine | Test model connection again |
| `llm_ensure_failed` | provider | The Self-Hosted Model API didn’t start | Check the self-hosted service in Settings › AI Engine, then try again | Open AI Engine settings |
| `context_window_too_small` | provider | This model can read only a little at once, so her character notes and tool descriptions were cut off | In Ollama’s settings, raise Context length to 16384 or more, then test the connection again in Settings › AI Engine | Test model connection again |
| `no_llm` | agentd | No chat model is available yet | Sign in or set up a model in Settings › AI Engine, then try again | Open AI Engine settings, Test model connection again |
| `select_model` | agentd | No model has been chosen for chat yet | Choose a model in Settings › AI Engine, then try again | Open AI Engine settings |
| `run_timeout` | agentd | This took too long and was stopped | Try again; for a big job, give it to the Operator in a few steps | — |
| `run_busy` | agentd | The Operator is still working on the last thing | Wait for the current reply to finish, or stop it first, then send | — |
| `runner_disconnected` | agentd | The program that runs the chat disconnected partway | Send again; if it keeps happening, restart the background service | Open Diagnostics |
| `restarted_mid_reply` | agentd | The app restarted while this reply was being written, so it didn’t finish | Select Retry to send it again | — |
| `runner_not_running` | agentd | The program that runs the chat isn’t running | Check again in Settings › AI Engine; if it still fails, restart the background service | Open AI Engine settings, Open Diagnostics |
| `sdk_startup_timeout` | agentd | The program that runs the chat didn’t start in time | Check again in Settings › AI Engine, then try again | Open AI Engine settings |
| `sdk_unavailable` | agentd | The program that runs the chat is missing a part it needs | Check again in Settings › AI Engine; if it still fails, reinstall it | Open AI Engine settings |
| `pi_runtime_unavailable` | agentd | The built-in chat program couldn’t start | Check again in Settings › AI Engine, then try again | Open AI Engine settings, Open log folder |
| `unknown_tool` | agentd | The Operator tried to use a tool that doesn’t exist | Send again; if it keeps happening, copy the diagnostics | Copy diagnostics |
| `frame_too_large` | agentd | What would go to the model this time is too large to send | Shorten it or attach fewer files, then try again | — |
| `plugin_invalid_setting` | agentd | The plug-in doesn’t accept this setting value | Choose or enter it again | — |
| `helper_exit` | helper | The system helper quit unexpectedly | Check the log; the app restarts it automatically, and if it keeps failing, reopen the app | Open log folder |
| `helper_protocol_mismatch` | helper | The system helper’s version doesn’t match this app | Reinstall the app | — |
| `permission_denied` | helper | The system hasn’t given the app the permission this action needs | Allow it in the system settings, then try again. On Windows this also happens when the target window runs as administrator; run this app as administrator, or pick another window | Open system permissions |
<!-- END:error-codes -->
