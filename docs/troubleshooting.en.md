# Troubleshooting

[简体中文](troubleshooting.md) · [Documentation index](README.en.md)

Every failure in the app carries a stable error code. The interface shows that code's reason and next step; this page says where the logs are and how to read them, lists troubleshooting steps by component, and ends with the table of every code. The codes come from `protocol/errors/errors.json`; how each layer passes them is in [protocol/errors/README.md](../protocol/errors/README.md).

## Where the logs are

The **app data directory** below is the shell's support directory:

| Platform | App data directory | Backend state directory | Page log directory |
|---|---|---|---|
| macOS | `~/Library/Application Support/local.agenticcomplex.companion` | `~/Library/Application Support/AgenticComplex/agentd` | `~/Library/Logs/AgenticComplex` |
| Windows | `%APPDATA%\local.agenticcomplex.companion` | `%LOCALAPPDATA%\Agentic Complex\agentd` | `%LOCALAPPDATA%\Agentic Complex\Logs` |

config.json lives in the app data directory; its `support_dir` and `agentd_state_dir` move the first two directories elsewhere, and with another `support_dir` the page log moves to `<app data directory>/logs`. The Dev Console uses directories of its own; see [Development](development.en.md#local-development-dev-console).

In `<app data directory>/logs/`:

| File | Written by | Content |
|---|---|---|
| `companion.log` | shell | The shell's log: child processes starting and stopping, the link to the Operator view, bridge ops; one `frames` line for every five minutes the Operator is shown, with the frame rate, the time of a frame and the GPU time |
| `agentd.log` | backend (agentd) | agentd's stdout and stderr |
| `avatar.log` | Operator view | The Operator view's output; before a non-zero exit its last line is `error: <code>: <detail>` |
| `helper.log` | platform helper | The helper's stderr |
| `services.log` | shell | External services (voice, motion, motion capture, model API): local commands |
| `error.jsonl` | shell | Every error the shell sees, one per line, in the format below |
| `agentd-error.jsonl` | agentd | Every error agentd sees, in the same format |
| `crashes/` | shell | Dumps (`.dmp`) of a crash of the shell or its display processes; the newest 3 are kept and none is uploaded. They hold part of the memory at the crash, so think before you send one |

The page log directory holds `ui.log`, the web panel's log. The backend state directory holds `agentd.sqlite` (conversations, memory, reminders), its daily backup `agentd.backup.sqlite`, and `activity.sqlite` (trace events, screen records); the local voice engine writes `gsv_cpp/logs/server.out` and `gsv_cpp/logs/sidecar.out` there, and Breeze `breeze_cpp/logs/server.out`. A log in `<app data directory>/logs/` over 20 MiB is renamed `<name>.1` (replacing the previous one) and a new file starts; for `ui.log` the limit is 1 MiB; a voice engine's output over 1 MiB is emptied at the engine's next start.

With **Settings › About › Developer Mode** on, the Logs tab of the Diagnostics page shows these files.

## The error record

Each line of `error.jsonl` and `agentd-error.jsonl` is one JSON object:

```json
{"t":"2026-01-01T08:00:00.000Z","component":"agentd","code":"timeout","message":"background turn failed: TimeoutError","turn_id":"…","trace_id":"…","count":1}
```

| Field | Meaning |
|---|---|
| `t` | UTC time, ISO 8601, to the millisecond |
| `component` | The part that wrote it. `error.jsonl`: `shell`, `renderer-link`, `bridge`, `page`, `agentd`, `host`, `helper`; `agentd-error.jsonl`: `agentd` |
| `code` | The error code; see the table at the end of this page |
| `message` | One English line, at most 300 characters; what each code of the shell writes is in `ERROR_CODES` of `app/electron/src/common/error-record.ts`; for the main forms of agentd see `agent/agentd/daemon/tracing.py` (`<source> turn failed: …`) and `agent/agentd/api/handler.py` (`<route> <code>`) |
| `detail` | Optional raw detail (exception, exit cause, the Operator view's `error:` line), at most 500 characters |
| `turn_id`, `trace_id` | Optional: the conversation turn that failed, the key into `trace_events` |
| `req` | Optional: the op or route (`<METHOD> <path>`) that failed |
| `cause`, `stage` | Optional: why it failed and how far it had come, names of `protocol/errors/faults.json` |
| `errors` | Optional: the chain of exceptions, the origin first; each has its type and where it happened (`file:line:column` of the app's own code, `module+0xoffset` of native code) |
| `errno`, `exit` | Optional: the system's name of the error; the status or signal a process ended with |
| `pid`, `up` | Optional: the process that failed and how many seconds it had run |
| `engine` | Optional: the local model that failed: its component's version, the model and the device it ran on |
| `build` | The version and commit that ran |
| `count` | How many occurrences the line stands for. Repeats of the same `component`, `code`, `message`, `stage`, `exit`, `cause` and place within a minute fold into one line with a count; agentd's records that carry a `turn_id` are not folded |

The shell and the backend write separate error records. Exception and exit details may contain user content. Review those details before sharing them, or start with Copy Diagnostics.

## Looking into one turn

In developer mode, open **Diagnostics › Chat Turns**. The list loads up to 200 turns from the past 24 hours. Search by the opening words, turn number, model or error code, or paste a `turn_id` or `trace_id`. An error linked to a turn opens its details directly. View Logs shows a time window that may also contain unrelated work.

For older records and independent actions, run these commands from the source root. Substitute the backend state directory listed above and the actual turn ID. The tool opens existing databases read-only and reads events from the `trace_events` table in `activity.sqlite`.

```sh
python3 -I tools/dev/inspect_activity.py summary "<backend state directory>" --check
python3 -I tools/dev/inspect_activity.py events "<backend state directory>" --turn "<turn_id>"
python3 -I tools/dev/inspect_activity.py events "<backend state directory>" --kind motion.chosen --kind motion.state --kind behavior.refused --behavior
```

- `summary` reports database, write-ahead log and top-level JSON file sizes. Add `--check` for a SQLite quick check of each store. This cannot tell you whether a turn was recorded in full.
- `events` shows the last 50 matching events in insertion order. Pass the returned `before` number to `--before` for older events. A `--turn` lookup includes events on the same trace without their own turn ID. Use `--trace` for a single trace or pass a record’s `causation_id` to `--event` to look up its cause.
- `input.received` marks the input. `turn.settled` gives the final state and error code. Independent actions may have no chat turn at all. Use `--epoch` with a `producer_epoch` to focus on one launch. Compare `motion.chosen`, `behavior.dispatched`, `behavior.refused`, `behavior.receipt` and `motion.state` to see what was selected, sent, refused, acknowledged and actually played.
- Default output omits chat text, tool arguments and exception messages. The `--behavior` option includes local action names, phases and reasons. Check these before sharing. Run `events --help` for all options.

## Copying diagnostics

**Settings › About › Copy Diagnostics** puts plain text on the clipboard: version and build, platform, the state of each child process (agentd, the Operator view, external services), the count and latest time of each code in `error.jsonl` and `agentd-error.jsonl`, and the file names of the crash dumps, if any. It holds no conversation text or memory. Attach it to an issue together with excerpts of the relevant logs. The Log Folder row beside it opens `<app data directory>/logs`; that row shows only in developer mode, so turn on Developer Mode in the same group first.

## Troubleshooting by component

### Operator Packs and the picture

- No Operator, text only: a build from source has no Operator view; that is expected (see [Contributing](../CONTRIBUTING.md)). In a release, read the last `error: <code>: <detail>` line of `avatar.log`, then `host_exit` in `error.jsonl`.
- Codes such as `pack_*`, `invalid_*` and `missing_*` mean the Operator Pack itself is incomplete or malformed: import it again with **Import Operator** on the Operator page; if it still fails, use a complete pack.
- `gpu_unavailable`: update the graphics driver; on Windows the Operator view needs a driver with Vulkan.
- When the live preview fails (`preview_*`), retry first; for `preview_adapter_mismatch`, assign the app one GPU in the system's graphics settings.
- A failed Operator switch (`switch_failed`) has the `message` `<from> -> <to> <code>`; look that code up below.

### Conversation and models

- A failed turn leaves a `<source> turn failed: …` line in `agentd-error.jsonl` with a code: the class of the model service's error (`quota_exhausted` balance or quota used up, `rate_limited`, `provider_overloaded`, `provider_error` internal error, `auth_expired`, `access_denied`, `context_too_long`, `model_unavailable`, `request_rejected`, `refusal`), or `timeout`, `network`, `cli_exit_<n>`, `unknown` and others. Services put the same class under different HTTP statuses (an empty balance is 402 at DeepSeek and 429 at OpenAI, Kimi and Zhipu), so the error text decides the class and the status only when the text is not recognized.
- Open **Settings › AI Engine** and press Check Again to see which step it stops at; an expired login or a missing model is fixed there. With the Pi AI Engine, its Model section has Test Connection.
- `network`: check the network and the system proxy settings (the app uses the system proxy settings automatically). `rate_limited`, `provider_overloaded`, `provider_error`: wait and try again; `quota_exhausted`: top up or check the model account's quota with the service; the app's own daily caps are in **Settings › AI Engine › Usage Limit**.
- The backend does not answer (the interface says “Background service didn’t come back”): read the last lines of `agentd.log` and `agentd_exit` (it quit) or `agentd_unresponsive` (it froze for a minute and the app restarted it) in `error.jsonl`. The Diagnostics page has Restart Background Service.
- To see what the Operator was given and which tools it called in a turn, read `trace_events` as above.

### Voice

- `speech_failed`: a line got no audio. Read the voice state in **Features › Voice**; with an external voice service, press Test Connection there to see whether it answers.
- The local voice engines write to `breeze_cpp/logs/server.out` (Breeze) and `gsv_cpp/logs/` (the built-in GPT-SoVITS) in the backend state directory, emptied at the next start once over 1 MiB; the local command of an external voice service goes to `services.log`.
- With Breeze, the voice state's reason codes (`connections.tts.reason` in `/diag/state`, shown in the UI as "Not supported: …" or "Failed to start: …") and what to do:
  - `not_configured:breeze_cpp` (Breeze voice engine is not installed or incomplete): the app has no `voice.breeze` component.
  - `breeze_model_absent` (No Breeze voice model yet): download or import one in Features › Voice. A model is never downloaded by itself.
  - Model download failed: the reason is shown in **Features › Voice** and is not a voice reason code. `download` means the file did not arrive whole, and pressing download again resumes from what is on disk; `disk_space` means too little free disk space; `io` means a file could not be read or written; `error:<exception type>` is any other error, the exception's type name after the colon.
  - `sha256`: after the download the sum is computed once and differs from the catalog's, and the file has been deleted. Download again; if it still differs, switch the download source `voice_model_source` in settings to the other one. An imported `.gguf` is not checked.
  - Not enough memory: there is no reason code of its own. When the model does not fit in memory or graphics memory `breeze-server` exits, and the reason is `engine_failed:server_exited: <exit code>`, or `engine_failed:crash_loop: …` after 5 crashes in a row (shown as "Voice engine error"); `breeze_cpp/logs/server.out` has the detail. Choose a smaller model in **Features › Voice**, where each model shows its estimated memory. On Windows, while local motion generation runs, a card with at most 8.5 GiB unloads Breeze's model first; lines in that time wait for it to come back, and fail as `engine_not_ready` if it does not.
  - `engine_broke` (The voice engine stopped): the built-in engine's process broke off while it made speech, or did not answer for 120 seconds. It starts again by itself and the next line is spoken. If it keeps happening, read `breeze_cpp/logs/server.out`.
  - `engine_not_ready` (The voice engine is not ready yet): a line waited 120 seconds and the built-in engine had not loaded its model. Try again later; on a slow disk or with little memory, choose a smaller model.
  - `unsupported:no_reference` (This Operator has no reference audio yet): the Operator Pack has no reference clip in this voice's language and the user uploaded none. For Breeze, upload one under **Voice › Voice Style** on the Operator page; the built-in GPT-SoVITS uses the pack's clips only, so switch to Breeze.
  - `unsupported:language_unsupported` (Breeze doesn’t support this language yet): Breeze speaks `zh` and `en` only, so a Japanese voice does not work. Switch to GPT-SoVITS in **Features › Voice**.

### System permissions

- `permission_denied`: the system has not granted a permission; the `message` names it. **Settings › Privacy & Data › System Permissions** shows each one; grant it in the system settings as the row says.
- `helper_exit`, `helper_protocol_mismatch`: read `helper.log`; the latter means the helper and the app are different versions, so reinstall the app.
- When screen awareness reads no window, look for `blacklist_unreadable` in `agentd-error.jsonl`: while the exclusion list cannot be read every window is hidden. Save the list again under **Features › Screen Awareness** (Excluded Apps and Sites).

### Pages and the shell

- `page_exception`: a page threw; the `message` carries the route and `detail` the failing component or source position. Switch to another page and back; if it repeats, copy diagnostics and open an issue.
- `op_failed`: an op a page called failed; the `message` is `<op> <code>`. A `detail` is the text key of the reason: `appMain:shared.disconnected` means that the connection to the Operator is lost, and the sentence is in `protocol/i18n/en/appMain.json`.
- `host_message_rejected`: the Operator view sent a message against the protocol and the shell dropped it; once in a while is harmless.
- `crash_loop`: a child process crashed 5 times within 300 seconds, and the shell now restarts it once a minute; if it stays down, read its log, then reopen the app.

## Error codes

The Fix column lists the actions the interface offers for the code. `cli_exit_<n>` stands for every code that starts with `cli_exit_`. The table is written by `python3 -I protocol/tools/gen_errors.py --write` from `protocol/errors/errors.json` and `protocol/i18n/en/`; do not edit it by hand.

<!-- BEGIN:error-codes -->
| Code | Component | Reason | Next step | Fix |
|---|---|---|---|---|
| `switching` | renderer | Another Operator switch hasn’t finished yet | Try again after the current switch finishes | — |
| `load_failed` | renderer | The Operator view couldn’t load this Operator | Check the details in the log; if it keeps happening, re-import this Operator Pack | Open log folder, Import Operator Pack |
| `pack_rejected` | renderer | The Operator Pack didn’t pass the Operator view’s checks | Re-import this Operator Pack | Import Operator Pack |
| `pack_frame_missing` | renderer | The Operator Pack is missing its render data file | Re-import this Operator Pack | Import Operator Pack |
| `pack_clip_missing` | renderer | The Operator Pack is missing a motion file it needs | Re-import this Operator Pack | Import Operator Pack |
| `expression_mapping_unadaptable` | renderer | The Operator Pack’s expression settings don’t work with this version of the app | Update the app, or re-import this Operator Pack | Import Operator Pack |
| `gpu_unavailable` | renderer | This computer’s graphics card can’t run the Operator view right now | Update the system and graphics driver, then reopen the app; if it still fails, copy the diagnostics | Copy Diagnostics |
| `host_exit` | renderer | The Operator view quit unexpectedly | Check the log; the app restarts it automatically | Open log folder |
| `startup_timeout` | renderer | The Operator view didn’t finish starting in time | Reopen the app; if it still fails, check the log | Open log folder |
| `unknown_character` | library | This Operator isn’t in the Operator library | Re-import this Operator Pack | Import Operator Pack |
| `catalog_character_identity_mismatch` | library | The Operator library entry points to another Operator’s pack | Re-import this Operator Pack | Import Operator Pack |
| `missing_or_escaping_file` | library | The Operator Pack is missing files, or a file points outside the pack | Re-import this Operator Pack | Import Operator Pack |
| `invalid_persona_or_lore` | library | The persona or background data in the Operator Pack is damaged | Re-import this Operator Pack | Import Operator Pack |
| `missing_character_definition` | library | The Operator Pack is missing its Operator definition file | Import a complete Operator Pack instead | Import Operator Pack |
| `invalid_json` | library | A file in the Operator Pack is damaged and can’t be read | Re-import this Operator Pack | Import Operator Pack |
| `invalid_character_id` | library | The Operator Pack’s Operator identifier is malformed or already used by another Operator | Import a valid Operator Pack instead | Import Operator Pack |
| `invalid_character_version` | library | The Operator Pack’s version number is invalid | Import a valid Operator Pack instead | Import Operator Pack |
| `missing_display_name` | library | The Operator Pack is missing the Operator’s name | Import a valid Operator Pack instead | Import Operator Pack |
| `character_definition_too_large` | library | The Operator Pack’s Operator definition file is too large | Import a valid Operator Pack instead | Import Operator Pack |
| `invalid_package` | library | The Operator Pack is damaged or in the wrong format | Re-import this Operator Pack | Import Operator Pack |
| `package_of_another_version` | library | This Operator Pack is for another version of the app | Import the Operator Pack made for this version | Import Operator Pack |
| `nothing_to_undo` | library | There is no Operator Pack change to undo | A change can’t be undone once 7 days have passed or a newer change is made | — |
| `file_in_use` | library | Another program is using a file of the Operator Pack | Close that program or wait a moment, then try again | — |
| `file_access_denied` | library | No permission to read or write a file of the Operator Pack or the library | Move the Operator Pack to another folder and try again. If that doesn’t help, check your security software and the system’s file permissions | — |
| `upgrade_base_changed` | library | This Operator was changed elsewhere during the upgrade, so the upgrade didn’t take effect | Upgrade again | — |
| `runtime_symlink` | library | The Operator Pack contains links or shortcuts | Import an Operator Pack without links instead | Import Operator Pack |
| `unsupported_package_file` | import | The selected file isn’t an Operator Pack | Select an Operator Pack file and try again | Import Operator Pack |
| `duplicate_character_in_selection` | import | The selection has several packs of the same Operator; only one of them was imported | Select only one version of the pack, then import | Import Operator Pack |
| `character_installed_requires_replace` | import | This Operator is already installed | Turn on Replace Installed Version, then import | Import Operator Pack |
| `same_version_different_content` | import | Same version as the installed Operator, but with different content | To replace it, turn on Replace Installed Version, then import | Import Operator Pack |
| `alias_collision` | import | The Operator’s alias conflicts with an installed Operator | Delete the conflicting Operator first, or use another Operator Pack | Import Operator Pack |
| `unsupported_model` | import | This model file can’t be imported | Check the exact reason, fix the file or choose another one, then import again | Import Operator Pack |
| `unsupported_base` | import | This Operator can’t lend its motions and lighting to the model | Choose another Operator for motions and lighting | Import Operator Pack |
| `missing_base` | import | The Operator that lends the model its motions and lighting isn’t in the library | Import that Operator Pack first, or choose another Operator | Import Operator Pack |
| `unsupported_archive` | import | Only ZIP archives are supported, or this ZIP is damaged | Unpack it first, then select the whole folder; if the archive is damaged, download it again or re-pack it | Import Operator Pack |
| `unsupported_texture` | import | The model’s textures can’t be used: one can’t be read, one is outside the model file, or together they are too large | Convert the textures to PNG and embed them in the model file; if they are too large, shrink or merge them first, then import again | Import Operator Pack |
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
| `preview_pack_load_failed` | preview | The live preview couldn’t load this Operator Pack | Re-import this Operator Pack | Import Operator Pack |
| `preview_request_invalid` | preview | The live preview received a request it can’t carry out | Try again; if it still fails, check the log | Open log folder |
| `preview_render_failed` | preview | The live preview hit an error while drawing this frame | Click Retry; if it keeps happening, check the log | Open log folder |
| `preview_disconnected` | preview | The live preview service disconnected | Click Retry | — |
| `preview_failed` | preview | The live preview failed to display | Open the live preview again; if it keeps happening, re-import this Operator Pack, and if it still fails, check the log | Import Operator Pack, Open log folder |
| `superseded` | shell | This request was replaced by a later one | No action needed | — |
| `not_connected` | shell | The Operator isn’t running on the desktop yet | Bring the Operator onto the desktop first, then try again | — |
| `connection_lost` | shell | The app lost its connection to the Operator view | Try again later; the app reconnects automatically | — |
| `switch_timeout` | shell | The Operator view didn’t finish switching Operators in time | Try again; if it still fails, check the log | Open log folder |
| `same_character` | shell | This Operator is already the current one | No action needed | — |
| `wrong_character` | shell | A different Operator is loaded on the desktop | Check the log for why the requested Operator failed | Open log folder |
| `pipe_in_use` | shell | The Operator connection channel is in use by another process | Quit other running copies of the app, then reopen it | — |
| `link_start_failed` | shell | The app couldn’t set up its connection channel to the Operator view | Reopen the app; if it still fails, check the log | Open log folder |
| `crash_loop` | shell | This process keeps crashing; it now tries again by itself every so often | Wait a moment for it to recover; if the issue persists, check the log or reopen the app | Open log folder, Copy Diagnostics |
| `op_failed` | shell | An action the window asked for didn’t finish | Try again; if it keeps happening, copy the diagnostics | Copy Diagnostics |
| `host_message_rejected` | shell | The app didn’t recognize something the Operator view sent, so it skipped it | Nothing to do; if it keeps happening, copy the diagnostics | Copy Diagnostics |
| `shell_exception` | shell | Something went wrong inside the app; the last action may not have finished | Try again; if it keeps happening, reopen the app and copy the diagnostics | Copy Diagnostics |
| `shell_process_gone` | shell | One of the app’s display processes quit unexpectedly and was restarted | Nothing to do; if it keeps happening, copy the diagnostics | Copy Diagnostics |
| `page_exception` | shell | Something went wrong on this page; some content may be missing | Switch to another page and come back; if it keeps happening, copy the diagnostics | Copy Diagnostics |
| `switch_failed` | shell | The Operator didn’t switch | Switch back to the previous Operator, or re-import this Operator Pack and switch again | Open log folder |
| `role_not_saved` | shell | The chosen Operator couldn’t be saved, so nothing was switched | Check the free disk space, then try again | — |
| `import_failed` | shell | The Operator Pack wasn’t imported | Check that the file is complete and import it again; if it still fails, open the details and copy the diagnostics | Import Operator Pack |
| `config_unreadable` | shell | The settings file can’t be read, so this change wasn’t saved | Click Open Config File in Settings, correct the file, then try again | — |
| `write_failed` | shell | The settings file couldn’t be written, so this change wasn’t saved | Close any program that is using config.json, then try again | — |
| `disk_full` | shell | The disk is full, so this change wasn’t saved | Free up some space, then try again | — |
| `no_state` | agentd | The background service isn’t ready yet | Try again later | — |
| `no_library` | agentd | The background service has no Operator library | Import an Operator Pack | Import Operator Pack |
| `character_changed` | agentd | The Operator’s state has changed | Wait until the Operator has finished switching, then do it again | — |
| `unknown_switch` | agentd | The background service can’t find a record of this switch | Start the switch again | — |
| `commit_failed` | agentd | The background service couldn’t finish switching Operators | Check the log, then try again | Open log folder |
| `internal_error` | agentd | The background service hit an error while handling this request | Check the log | Open Diagnostics, Open log folder, Copy Diagnostics |
| `startup_failed` | shell | Part of the app did not start | Reopen the app. If it still fails, copy the diagnostics | Open log folder, Copy Diagnostics |
| `engine_failed` | agentd | The voice, motion or motion capture engine on this computer did not run properly | The app tries again by itself. If it keeps failing, download the component again | Open log folder, Copy Diagnostics |
| `install_failed` | agentd | The component or model was not installed | Check the network and disk space, then download it again | Open log folder, Copy Diagnostics |
| `agentd_exit` | agentd | The background service quit unexpectedly | Check the log; the app usually restarts it by itself, and if it never comes back, copy the diagnostics | Open log folder, Copy Diagnostics |
| `agentd_unresponsive` | agentd | The background service froze and stopped responding | The app restarts it by itself; if it keeps happening, copy the diagnostics | Open log folder, Copy Diagnostics |
| `local_data_newer_version` | agentd | Local data comes from a newer version of the app, which this version can’t read | Use Delete All Local Data in Settings › Privacy & Data, or reinstall the newer version of the app | Open data settings |
| `store_damaged` | agentd | The file with your conversations, memories and reminders is damaged and there is no backup to use, so the background service can’t start | If you made a backup of this file yourself, quit the app and put it in the damaged file’s place; if not, use Delete All Local Data in Settings › Privacy & Data to start over | Open data settings |
| `store_restored` | agentd | The file with your conversations, memories and reminders was damaged, so the latest backup took its place | Conversations, memories, reminders and tasks from after the backup are gone; add again what you need | — |
| `store_copy_failed` | agentd | Today’s backup of your conversations and memories wasn’t made: the disk is nearly full, or the file that holds them is damaged | Free up some disk space, then restart the background service; if the file is damaged and there is still an earlier backup, the restart puts it in the file’s place | — |
| `no_disk_space` | agentd | The disk is full, so the background service can’t start | Free up some space, then restart the background service | Open Diagnostics |
| `delete_incomplete` | agentd | Some model files couldn’t be deleted; another program may have them open | Delete again in a moment; if it still fails, restart the app and delete again | — |
| `http_4xx` | agentd | The background service didn’t accept this request | Check what you entered and try again; if it keeps happening, copy the diagnostics | Copy Diagnostics |
| `http_5xx` | agentd | The background service hit an error with this request | Try again later; if it keeps happening, restart the background service | Open Diagnostics, Copy Diagnostics |
| `speech_failed` | agentd | This reply couldn’t be turned into speech | Test the voice service again; if it still fails, check Voice Synthesis in Features | Test voice service again, Open Voice Synthesis settings |
| `blacklist_unreadable` | agentd | The exclusion list can’t be read; until it’s fixed, the Operator sees no windows | Save the exclusion list again in Features › Screen Awareness | Open exclusion list |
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
| `context_too_long` | provider | This request is too long for the model to read | Start a new topic, or switch to a model that reads longer content in Settings › AI Engine | Open AI Engine settings |
| `model_unavailable` | provider | The model service can’t find the selected model; it may have been retired or renamed | Pick a model again in Settings › AI Engine | Open AI Engine settings |
| `request_rejected` | provider | The model service didn’t accept the content or settings of this request | Try again; if it keeps happening, switch models in Settings › AI Engine | Open AI Engine settings |
| `model_tools_unsupported` | provider | The selected model doesn’t support tool calls, so the Operator can’t use it | Switch to a model that supports tool calls in Settings › AI Engine | Open AI Engine settings |
| `local_model_offline` | provider | The model service on this computer isn’t running | Start it (for example Ollama or LM Studio), then test the connection again in Settings › AI Engine | Test model connection again |
| `context_window_too_small` | provider | This model can read only a little at once, so the Operator’s persona and the tool descriptions were cut off | In Ollama’s settings, raise Context length to 16384 or more, then test the connection again in Settings › AI Engine | Test model connection again |
| `no_llm` | agentd | No chat model is available yet | Sign in or set up a model in Settings › AI Engine, then try again | Open AI Engine settings, Test model connection again |
| `select_model` | agentd | No model has been chosen for chat yet | Choose a model in Settings › AI Engine, then try again | Open AI Engine settings |
| `run_timeout` | agentd | This took too long and was stopped | Try again; for a big job, give it to the Operator in a few steps | — |
| `run_busy` | agentd | The Operator is still working on the last thing | Wait for the current reply to finish, or stop it first, then send | — |
| `runner_disconnected` | agentd | The program that runs the chat disconnected partway | Send again; if it keeps happening, restart the background service | Open Diagnostics |
| `pilot_left` | agentd | The program that answered in the character’s place disconnected before it finished | Connect it again, or open another topic to talk to the character directly | — |
| `pilot_silent` | agentd | The bot did not answer | Check that the bot is running and reports no error, then say it again | — |
| `pilot_unreachable` | agentd | The bot can’t be reached | Check that the bot is running and its address is right, then say it again | — |
| `pilot_refused` | agentd | The bot does not accept the current key | Correct its key in Features › External Agent Access | — |
| `pilot_failed` | agentd | The bot failed while it answered | The details give its reason; once that is fixed, say it again | — |
| `restarted_mid_reply` | agentd | The app restarted while this reply was being written, so it didn’t finish | Select Retry to send it again | — |
| `runner_not_running` | agentd | The program that runs the chat isn’t running | Check again in Settings › AI Engine; if it still fails, restart the background service | Open AI Engine settings, Open Diagnostics |
| `sdk_startup_timeout` | agentd | The program that runs the chat didn’t start in time | Check again in Settings › AI Engine, then try again | Open AI Engine settings |
| `sdk_unavailable` | agentd | The program that runs the chat is missing a part it needs | Check again in Settings › AI Engine; if it still fails, reinstall the app | Open AI Engine settings |
| `pi_runtime_unavailable` | agentd | The built-in chat program couldn’t start | Check again in Settings › AI Engine, then try again | Open AI Engine settings, Open log folder |
| `unknown_tool` | agentd | The Operator tried to use a tool that doesn’t exist | Send again; if it keeps happening, copy the diagnostics | Copy Diagnostics |
| `frame_too_large` | agentd | What would go to the model this time is too large to send | Shorten it or attach fewer files, then try again | — |
| `plugin_invalid_setting` | agentd | The plug-in doesn’t accept this setting value | Choose or enter it again | — |
| `helper_exit` | helper | The system helper quit unexpectedly | Check the log; the app restarts it automatically, and if it keeps failing, reopen the app | Open log folder |
| `part_failed` | renderer | One feature of the character display or the system helper failed; the rest keeps running | Nothing to do; if it keeps happening, copy the diagnostics | Open log folder, Copy Diagnostics |
| `helper_protocol_mismatch` | helper | The system helper’s version doesn’t match this app | Reinstall the app | — |
| `permission_denied` | helper | The system hasn’t given the app the permission this action needs | macOS: Allow it in the system settings, then try again. Windows: Allow it in the system settings, then try again. This also happens when the target window runs as administrator; run this app as administrator, or pick another window | Open system permissions |
<!-- END:error-codes -->
