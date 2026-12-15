# Tool gateway and authorization paths

[简体中文](tool-gateway.md)

For each tool call offered to a model, `agent/agentd/tool_gateway/` selects the authorization method, timeout, and revocation behavior, and records events in the shared decision trace and effect ledger. Companion makes the final decision on desktop tools (plug-in switches, blacklist and refusal rules, Stop, user takeover). The gateway names the method, holds the agentd side of the desktop lease, and records events.

| Module | Contents |
|---|---|
| [policy.py](../../agent/agentd/tool_gateway/policy.py) | `ApprovalPolicy` (the `POLICY` singleton), `Verdict`, and `WINDOWS`. The only module that calls `danger.classify`. |
| [registry.py](../../agent/agentd/tool_gateway/registry.py) | `ToolSpec`, `BUILTIN` (metadata for every built-in tool), `ToolRegistry.offer()`, and `mcp_tools()`. |
| [ledger.py](../../agent/agentd/tool_gateway/ledger.py) | `EffectLedger`, the bookkeeping API for the `character_effects` table in `runs.sqlite` (`infra.paths.runs_db()`): effects are prepared and settled only through it. |
| [desktop.py](../../agent/agentd/tool_gateway/desktop.py) | `DesktopLeases` for character runs, plus `release_session`, `status`, and `session_client` for app-owned sessions. This module is the only constructor of `ComputerControlClient`. |
| [computer_toolset.py](../../agent/agentd/tool_gateway/computer_toolset.py) | `available()` and `run_desktop_task()`: `desktop_task` as one bounded sub-run on the `computer` route's AI Engine. Actions use the same lease through the host, independently of the CLI's computer-use tools. |
| [gateway.py](../../agent/agentd/tool_gateway/gateway.py) | `ToolGateway` (one per `CharacterAgentController`, as `self.tools`), `ToolSession`, and `SessionKey`. |

Rules for dangerous commands and paths live in [danger.py](../../agent/agentd/sessions/danger.py). Each enforcement path keeps its own presenter. Broker cards use [approvals.py](../../agent/agentd/sessions/approvals.py), and individual approvals use [interactions.py](../../agent/agentd/character_agent/services/interactions.py) and the web card [ApprovalCard.tsx](../../web/src/features/approval/ApprovalCard.tsx).

## Paths

| Path | Caller | Policy call | Method | Presenter | Records |
|---|---|---|---|---|---|
| Claude PermissionRequest (HTTP hook for an app-owned session, or the approval hook the user installed) | `api/hooks.py` `/hook/claude` → `broker.open` | `POLICY.card` | `card` | Broker card | `approval.*` |
| Codex command and file change approvals | `own.py` `ask` → `broker.open` | `POLICY.card` | `card` | Broker card | `approval.*`, `tool.verdict` |
| Dispatch | `sessions/dispatch.py` → `broker.open(kind="dispatch")` | `POLICY.window("dispatch")`. Prompts bypass danger classification. | `card` | Broker card | `dispatch.*` |
| Codex `desktop_act` approval form (app-owned session) | `mcpServer/elicitation/request` in `own.py` | `POLICY.desktop_elicitation` | `native_panel`, `card` | When Companion reports computer use enabled, the form is accepted directly and Companion decides. Otherwise the broker presents a card. | `tool.verdict` |
| Character `desktop_*` | Native handler in `integration.py` → `tools.desktop.call` | `POLICY.desktop("character", name)` | `none`, `native_panel` | Companion executor | `tool.verdict`, `desktop.lease_*`. `desktop_act` and `desktop_task` write to the ledger. |
| Character `schedule_update` (enable, disable, edit, delete or run a schedule now) | `OrchestrationTurn._schedule_update` in `orchestration.py` → `interactions.approve(single_only=True)` | —. Every call shows a card, with no allow-for-this-conversation option. | `card` | Individual approval inbox | Inbox entry |
| Character `settings_update` (companion mode and quiet hours, muted line kinds, observation pause, reply language; never credentials, AI Engine, privacy blacklist or folder scopes) | `OrchestrationTurn._settings_update` in `orchestration.py` → `interactions.approve(single_only=True)` | —. Every call shows a card, with no allow-for-this-conversation option. | `card` | Individual approval inbox | Inbox entry |
| App-owned session `desktop_*` (MCP facade) | `tools/computer_use_mcp.py` | Companion decides | `native_panel` | Companion executor | — |
| Approval for an AI Engine's own tools, including the user's own MCP servers | AI Engine runner permission request → `_harness_permission` in `integration.py` → `interactions.approve` | —. With approval on, Pi asks for `bash`, `powershell`, `write`, `edit`, and every `mcp__*` call. codex, claude, and acp ask when their CLI asks. | `exact_call` | Individual approval inbox | Inbox entry |
| Other built-in character tools | `runtime.py` → `tools.registry.offer(mode, ...)` | Availability determined by mode | `none`, `run_actions`, `scope` | — | — |
| Character `web_search`, `web_fetch` | `runtime.py` → `WebTurn.call` in `tool_gateway/web.py` → `interactions.approved` | `POLICY.web`. Search shows no card; fetch shows one card per new host in a run (`single_only`) and does not follow a redirect to another host. | `none`, `card` | Individual approval inbox | `tool.verdict`, inbox entry |
| Task verification commands | `check_verify` in `sessions/tasks.py` | `POLICY.verify_command` | `none` | — | — |

`tool.verdict` carries `tool, method, dangerous, rule, reason`. `ApprovalBroker.report` writes it to the decision trace (see [trace_format.py](../../agent/agentd/traces/trace_format.py)). Character paths use the run ID and app-owned sessions use the session ID.

## Methods

| Method | Meaning | Prompt window | Authorization lifetime |
|---|---|---|---|
| `none` | Available without prompting for read-only tools, and tools that revoke their own grant. | — | Current call |
| `run_actions` | The run mode determines availability. `actions` is a foreground text or voice run recorded in memory. Offered tools are callable. | — | Current run |
| `scope` | Restricted to the workspace in the run's `scope_id`. | — | Current run |
| `card` | Broker card. Dangerous calls use `single_only` and offer a one-time grant. | Hook card `hook_timeout - margin` (55 s by default), or `dispatch` for dispatch | Current call or a user-selected session scope |
| `native_panel` | Companion's executor decides: allowed while the plug-in is on, with no per-window grant. agentd only names the method. | — | Current call |
| `exact_call` | One individual approval card per AI Engine tool call. | `exact_call` | Current call |

## Time limits

| Name | Value | Unit | Location | Meaning |
|---|---|---|---|---|
| `dispatch` | 600 | s | `WINDOWS` | Time for the user to answer a dispatch card |
| `exact_call` | 180 | s | `WINDOWS` | Time for the user to answer an individual approval |
| `native_snapshot_ttl` | 60 | s | `SNAPSHOT.seconds` (enforced by Companion) | Lifetime of an observation snapshot |
| `IDLE_RELEASE` | 120 | s | `desktop.py` | Time to retain the character lease after the last conversation run ends |
| `ACQUIRE_WAIT` | 3 | s | `desktop.py` | Maximum time for a new lease to wait for release in progress |

`POLICY.window(name)` reads `WINDOWS`. `native_snapshot_ttl` is a constant in [computer-control.ts](../../app/electron/src/common/computer-control.ts) that Companion's `ControlSnapshots` enforces. Actions have no count or time limit.

## Revocation

| Method | Revocation reasons |
|---|---|
| `native_panel` | `run_end`, `turn_cancelled`, `user_cancelled_task`, `context_changed`, `scope_revoked`, `memory_changed`, `history_cleared`, `runtime_changed`, `shutdown`, `own_delete`, `own_interrupt`, `own_idle`, `own_stop`, `own_turn_end`, `conversation_idle`, `conversation_switch` |
| `exact_call` | `call_returned`, `expired`, `run_invalidated`, `shutdown` |
| `card` | `expired`, `tool_event`, `agent_stopped`, `session_ended`, `shutdown`, `reset` |

### Release and cancellation

A desktop session ends in one of two native calls: `desktop_release` hands the session back (and lifts a Stop the user pressed on it) without showing the card as "task cancelled"; `desktop_cancel` aborts the action that session has in hand at once. A failed call is not retried.

| Reason | Native call | Initiator |
|---|---|---|
| `run_end` | `desktop_release` | Character run ends as `ToolSession` exits. If the run belongs to a conversation, this starts the `IDLE_RELEASE` timer. Runs that used `desktop_task`, and leases the user stopped during the run (`stopped` received), release immediately. |
| `conversation_idle` | `desktop_release` | `IDLE_RELEASE` has elapsed after the last run in a conversation. |
| `conversation_switch` | `desktop_release` | A run from a different conversation starts. |
| `shutdown` | `desktop_release` | agentd shuts down. |
| `own_turn_end` | `desktop_release` | Each app-owned session turn ends. |
| `own_idle` | `desktop_release` | App-owned session is reaped when idle. |
| `turn_cancelled` | `desktop_cancel` | Character turn is cancelled. |
| `user_cancelled_task` | `desktop_cancel` | User cancels the character task. |
| `user_spoke` | `desktop_cancel` | The user starts a new turn (typed or spoken, run as a side line) while her run goes on: a run inside a `desktop_task` now is stopped, as with `stop_keep`. |
| `context_changed`, `scope_revoked`, `memory_changed`, `history_cleared`, `runtime_changed` | `desktop_cancel` | Changes that invalidate a character run via `close_all` or individual `close`. |
| `own_delete`, `own_interrupt`, `own_stop` | `desktop_cancel` | App-owned session is deleted, interrupted, or stopped. |

### Character desktop leases

- One lease per conversation, or per run when no conversation exists. The first `desktop_*` call opens it. The native session ID is `character:<conversation_id>`, or `character:<run_id>` outside a conversation. Subsequent runs in the conversation reuse the lease.
- Release occurs `IDLE_RELEASE` after the last run ends. A new run in the same conversation cancels the timer. A run in another conversation releases the previous lease immediately.
- The `desktop_cancel` reasons above revoke access immediately.
- A new lease waits up to `ACQUIRE_WAIT` for an in-progress release to finish, so a late release for the same session cannot void the next run's observation.
- In an ordinary desktop tool's result, text is filtered on the way out and nested image fields are dropped. A `desktop_observe` result reaches the model as one block of text (`computer_use.observation_text`, see "Observation and actions" below), plus a PNG image block when an image is requested (`include_image`); any other result with an image at its top level returns a JSON text block plus a PNG image block (`computer_use.mcp_result`), never the image as prompt text. The internal `computer_call` for `desktop_task` uses the same lease to get the full result (including `elements`) and pass images; images stay in memory and out of the trace.
- `desktop_task` (`available()`) requires a `computer` route AI Engine whose adapter passes image tool results to the model (pi, codex, or claude; for acp, the probed `promptCapabilities.image` must be true), the Companion bridge, and enabled computer use reported by the bridge. The sub-run offers only screenshot (a screenshot plus the text tree, whose line number is the `element_id`), press, click (one left click), type (replaces the whole value of a text control from the latest screenshot), vertical scroll, and done. Click and scroll given an `element_id` take that control's center in the latest snapshot, otherwise pixel coordinates of the latest screenshot. Before the AI Engine starts, the sub-run reads the window once itself (the text tree with names, no image; with `fresh`, so it is the whole tree even when the turn read the same window shortly before) and puts it after the goal in the first message, inside `<window>`; that read is the latest snapshot and counts as no step, so the first step can act on an `element_id` directly. Screenshots read the names too (`include_text`), as the settled read after an action does; an action at `x`, `y` needs a screenshot first and otherwise returns `screenshot_required`. Each action hands the model the settled window the shell returns (a diff text tree, see "Observation and actions" below); it is the latest snapshot and the next action uses it directly, with no extra observation; the model takes another screenshot itself when it needs to see the window. When an action returns `user_acted`, the model gets the window read again, and the prompt has it compare that with the goal: if the user already did this step, go on; if the window moved away from the goal or it cannot tell, end and ask the user in one sentence. `USER_ACTED_MAX` (3) such actions in a row end the run with `user_acted`. Every call except done counts as a step, with a default and limit of 30 steps (`max_actions`), and the whole task runs for up to 180 seconds. A refusal from the host ends the run immediately, without waiting or retrying. Screenshots reach the AI Engine in memory only; each call records one `desktop.task_member` event with just the member name, step count, and result code (`{member, count, code}`).
- `desktop_task` takes a `mode`: `act` (the default, acting for the user as above) or `guide` (teaching the user). `available()` returns the modes usable now: `act` needs the conditions above, `guide` only the bridge reporting `reading` (screen reading or computer use on), with no image-capable AI Engine required. When only `guide` is usable, the tool's `mode` lists only `guide` and is required. A `guide` sub-run offers only desktop_observe (the text tree, no image), desktop_show (frames one line of the latest snapshot with an instruction of at most 40 characters), desktop_wait_user, and done, and no acting tool; it too reads the window into the first message, so its first call can be desktop_show and no call is spent on a missing observation; after that it uses the tree the last desktop_wait_user returned and calls desktop_observe only to read the window again; step and time limits are as above; at its end `guide.clear("guide_end")` takes the annotations down. When the user starts a new turn (`say`; a turn she starts herself does not count), the run a `desktop_task` (either mode) goes on in is stopped by `DesktopLeases.end_tasks`: `desktop_wait_user` returns `stopped` at once, later frames and actions return `stopped`, and the sub-run ends and takes its annotations down; the new turn starts as usual.
- The character's `desktop_show(snapshot_id, element_id, text)` and `desktop_wait_user(snapshot_id, element_id, timeout_s)` run in agentd and never reach the shell: `desktop_show` looks the line up in the lease's snapshot table and has the guide frame it (`text` cut to 40 characters), returning `stale_snapshot` when it is not there. `desktop_wait_user` (default 30 seconds, 1-120) re-reads the same window through the lease every 0.7 seconds (the shell answers with a diff against `previous`) and hears the presses the guide relays (`POST /annotations/pressed`); after a press it reads the window 0.4 seconds later. What the window changes by itself while the user does not touch the keyboard or mouse (the system renaming an untitled document, say) is not taken for the user's step: each re-read carries `watch_input`, and the shell answers with `user_inputs` (the count of the user's keys, clicks and scrolls; mouse moves do not count). A change between two reads the count did not grow between is the window's own; when it grew, the window is read again 0.4 seconds later and the step is told from what both reads changed. When the shell gives no count (`user_inputs` null, the input watch could not start), the signal is `user_now`'s `input_active` (HID idle of at most 2 seconds in the shell's `POST /user/coarse`, sent every 2 seconds; mouse moves count too; `desktop.recent_input`), and while it is false the read is skipped; without beats (`presence` `unknown`) or while observation is paused the signal does not count and the window is read every 0.7 seconds as before. When a read was skipped, the window is read once more as the wait times out and the timeout carries that read. The target line going ends the wait whoever made it go. `target`: the press was in that box, or the target line is `~` (value, selection or expansion changed) or `-` (gone while the window stays) in the diff; `elsewhere`: other lines changed (in those reads only), or the press was in another box on the window; `timeout`; `stopped`: the shell answers `stopped`, the run is no longer current, or the run was stopped (the user's stop, or a new turn of the user's while it was in a `desktop_task`); `window_gone`: the shell answers `target_ambiguous` or `target_changed`. The line number follows the `+` and `-` lines above it; whole trees (a truncated window) are compared line by line with the previous whole tree. It returns `{outcome, element_id, snapshot_id, target, mode, tree, lines, truncated, focused, pointer, selected_text}`, without `elements`, and holds no lease lock while it waits.

### App-owned session desktop sessions

An app-owned session uses its session ID as the native session ID. Each turn ends by releasing it with `own_turn_end`.

## Effect ledger

`EffectLedger` is the bookkeeping API for the `character_effects` table in `<state_dir>/character-agent/runs.sqlite` (`prepare`, `settle`, `effect`, `effects`, `unsettled`, and `reconcile`): effects are prepared and settled only through it. `RunStore` writes the table directly in two places: on open it marks unsettled `prepared` effects `unknown`, and deleting a run deletes its effects with it.

| Writer | Tool | `run_id` | Receipt |
|---|---|---|---|
| Character run (`runtime.py`) | `desktop_act`, `desktop_task` | Character run ID | `{"effect", "tool"}`. `committed` when `effect` is `confirmed`, otherwise `unknown`. |

- Reusing an effect ID returns the original receipt for `committed` and `effect_unknown` for other states. Different input or a different run returns `effect_conflict`.
- A handler exception records `unknown`. A process exit leaves `prepared` for cleanup on restart. A character run with unsettled effects cannot resume and reports `effect_unknown`.
- The workspace `effects` table is the write-ahead log for artifact writes. `EffectLedger.reconcile` reads it.

## Registry

`BUILTIN` provides a `ToolSpec` for each built-in tool. The schemas live in their owning modules. `ToolRegistry.offer(mode, definitions)` keeps every registered definition whatever the mode and drops unregistered names (deny by default). A tool the mode does not allow returns `tool_not_allowed_in_mode` from `call()` in `runtime.py`. The app-owned session MCP facade lists tools with `mcp_tools("own_session")`.

| Family | Tools | Methods | Callers | Modes |
|---|---|---|---|---|
| `knowledge` | `personal_profile`, `knowledge_search`, `knowledge_read`, `task_context`, `behavior_context`, `observation_status`, `observation_search`, `observation_read`, `observation_changes`, `observation_image`, `observation_refresh` | `none` | `character`, `character_side`, `character_background` | All |
| `desktop` | `desktop_status`, `desktop_observe`, `desktop_act`, `desktop_verify`, `desktop_cancel`, `desktop_task` | `none`, `native_panel` | `character`, `own_session` | `actions` |
| `desktop` | `desktop_show`, `desktop_wait_user` | `none`, `native_panel` | `character` | `actions`, `read_only` |
| `embodied` | `avatar_face`, `avatar_facing_status`, `avatar_motions_list`, `avatar_motion`, `avatar_outfits_list`, `avatar_outfit` | `none` | `character` | `actions`, `embodied_only`; `avatar_outfit` only `actions` |
| `workspace` | `artifact_write`, `artifact_read`, `artifact_verify`, `document_read` | `scope` | `character`, `character_background` | `actions`, `background` |
| `task` | `task_plan`, `artifact_read_previous` | `run_actions`, `scope` | `character`, `character_background` | `actions`, `background` |
| `memory` | `memory_propose` | `run_actions` | `character` | `actions` |
| `orchestration` | `dispatch_session`, `dispatch_status`, `reminders_list`, `reminder_create`, `reminder_update`, `focus_start`, `focus_status`, `focus_stop`, `goals_list`, `goal_create`, `goal_update`, `background_start`, `background_status`, `background_cancel`, `task_continue`, `schedule_propose`, `schedules_list`, `schedule_update`, `settings_read`, `settings_update` | `none`, `card`, `run_actions` | `character` | `actions` |
| `interaction` | `ask_user` | `none` | `character`, `character_background` | `actions`, `background` |
| `web` | `web_search`, `web_fetch` | `none`, `card` | `character`, `character_background` | `actions`, `read_only`, `background` |

`desktop_task` is offered only to `character`, outside the app-owned session MCP tool list. `desktop_act` and `desktop_task` carry a `receipt`. UI effects require separate confirmation, so `desktop_task` keeps its aggregate receipt as `unverifiable`.

## Computer use

Own Claude and Codex sessions and the character's own runs use one set of desktop tools, `desktop_status`, `desktop_observe`, `desktop_act`, `desktop_verify`, and `desktop_cancel`, which Companion executes natively with AX and targeted events: own sessions call them through a temporary MCP config, and character runs reach them directly through agentd's `DesktopLeases` (see "Character desktop leases" above). There is no second planning model, and the user's global MCP config is never changed.

### Enabling

1. Turn on 设置 › 功能 › 屏幕识读 (Settings › Features › Screen Reading; `plugins.screen_reading`) or 电脑操作 (Computer Control; `plugins.computer_use`); both default to `false`. Turning one on is the consent: no window or session is asked for again. With either on, a session can observe, read values, and take screenshots; only with Computer Control on can it act (press, fill, select, insert text, press keys, click, drag, scroll). agentd injects the desktop tools only when Computer Control is on at startup; the executor reads both switches again before every request and action and, while one is off, returns `disabled` with a message naming where in settings to turn it on.
2. A session must name the target app's bundle ID or PID, and also a `window_id` when the app has several windows. `desktop_status(target)` lists only that app's window numbers and geometry, without titles; it also reports `enabled` (whether it may act), `reading` (whether it may observe), the system's Accessibility and Screen Recording permissions, and whether this session was stopped.
3. System permissions (Accessibility, Screen Recording) are granted by the system and cannot be bypassed; without Accessibility the call returns `ax_permission_required` with a message naming where in System Settings to allow it. The executor never opens a system prompt itself.
4. An observation returns a snapshot ID and a line-numbered text tree of controls; an action must point at an unexpired snapshot of this session, the window unchanged and, for coordinate actions, not moved; an action returns the settled window and a new snapshot, then verify with an explicit expected value or title, compared as text (a switch's 1 or 0 too); on a snapshot read with text the verify returns the `value` and `title` it read, redacted. `effect` is `confirmed` when the helper read back the value or selection it set, or when the window settled after the action differs from the snapshot acted on; only with neither is it `unverifiable`, which means just that the action was sent and does not count as done.
5. The user steps in in two ways. 停止 (Stop) (`computerUse.stop`, the button in the top bar of the main window while computer use is running) aborts the action at hand or its wait to settle, and a stopped session answers `stopped` to observations and actions until agentd releases it, so the whole task is void; `desktop_cancel` aborts the action that session has in hand. Taking over: with computer use on, the executor watches the user's key presses, clicks and scrolls from a session's first read of a window (a session with only screen reading on is watched too once agentd's read carries `watch_input`, for `desktop_wait_user`; the watch stops when no released session needs it); real input stops the action at hand at once (`user_paused`) and voids every old observation, and the next action goes only after the user has been still for `USER_QUIET_MS` (800 ms), else it is `user_paused` again; input that comes between two actions makes that session's next action `user_paused` once, even after a fresh observation, so it is never missed. Input while no session has acted yet counts too: when the user used the keyboard or mouse after the snapshot an action uses was read, or less than `USER_QUIET_MS` ago, a session's first action is `user_paused` as well. agentd does not hand `user_paused` to the model as a failure: it reads the window again the way the snapshot acted on was read (`include_text`, `include_image`) and returns that with `user_acted: true` as the result of this `desktop_act`, and the model decides against the goal whether to go on or ask the user. The system pointer never moves; an action that needs the front first brings the target window there (see the table).

`read_only` sessions have no `desktop_act`; acting needs a `workspace_write` session. `type` and `set_value` both replace the whole value and append no keystrokes. The clipboard and files are never touched. The actions (`control.act`'s `action`, the same name and params on both platforms; "in front" means the helper first activates the target app and raises only the target window, and acts once that window is the main window of the front app, else answers `foreground_required`; "pointer" whether the user's system pointer moves):

| Action | Params | macOS | Windows |
|---|---|---|---|
| `press` | `element_id` | AX's press actions, in front (a control that sends its action to the keyboard focus, as a format bar's, does nothing in an app that is not active) | UIA Invoke, Toggle, ExpandCollapse or SelectionItem |
| `set_value`, `type` | `element_id`, `text` | set AXValue; a combo box (AXComboBox) that offers AXConfirm is then confirmed, in front and with the keyboard focus on it (`action_refused` when AX cannot give it the focus: `click` it first); a text field is not confirmed, since that may submit a form: follow with `key return` where the app waits for it | ValuePattern.SetValue |
| `select` | `element_id`, `text` (first occurrence) or `start`, `length` (characters) | set AXSelectedTextRange; `unsupported_action` when it cannot be set | `Select` of a TextPattern range; `unsupported_action` without a text pattern |
| `insert_text` | `text`, optional `element_id` | set the focused control's (or that control's) AXSelectedText; when it cannot be set, typed as key events to the target's process, in front | when the value and text patterns agree, `SetValue` of the value with the selection replaced and the caret after the text; else `KEYEVENTF_UNICODE` units by `SendInput` (the window in front) |
| `key` | `key`, `modifiers` (`cmd`, `ctrl`, `alt`, `shift`), optional `element_id` (focused first) | key events to the target's process, in front; with an `element_id` it is focused first, and when the focus is not on it (or inside it) the answer is `action_refused` and no key goes; the pointer stays | `SendInput`, the target window in front; `cmd` is the Windows key |
| `click`, `right_click`, `double_click` | `x`, `y` | mouse events to the target's process carrying the target window's number and the point in it (AppKit hands an event to a window by these two), in front; the pointer stays | `SendInput`, in front; the pointer moves |
| `scroll` | `x`, `y`, `delta_y` | as above | as above |
| `drag` | `x`, `y`, `to_x`, `to_y` (both in the window, neither covered) | down, `drag_steps` moves, up, over `drag_ms` | the same by `SendInput`; the pointer moves |

The key combinations `key` refuses are C12 `ops.json`'s `refused_keys`, one list per platform, which both helpers read from their generated tables: when every modifier of an entry is held and the key is its key (an entry without a key covers every key) the answer is `action_refused`. macOS: `cmd+q`, `cmd+tab`, `cmd+space`, `cmd+shift+q`, `ctrl+cmd+q`, `cmd+alt+escape`; Windows: `alt+f4`, `alt+tab`, `cmd` (every combination with the Windows key), `ctrl+alt+delete`, `ctrl+shift+escape`. `key` and `insert_text` check the keyboard focus first: on a password field they answer `secure_element`; in another window of the app they check again once the target window is raised.

### Observation and actions

- `desktop_observe`: the shell calls the helper's `control.observe`, passing the id of this session's unexpired previous snapshot of the same window as `previous` (not when the request carries `fresh: true`, which gets the whole tree); agentd gets `{snapshot_id, target, tree, mode, lines, truncated, elements, focused, selected_text, pointer, expires_in_s, user_inputs}`, plus `image` when there is one. The shell masks `tree` and `selected_text`; `selected_text` is given only when text is read. `user_inputs`: while the input watch is on, the shell's count of the user's key presses, clicks and scrolls before the read; null while it is off. A request with `watch_input: true` starts the watch even for a session that may only read; when it cannot start, the read is answered as usual with `user_inputs` null. `fresh` and `watch_input` are agentd's own (`computer_use.OWN_OBSERVE_FLAGS`) and not in the model's schema; agentd keeps each snapshot's `user_inputs` in its snapshot table.
- When the helper refuses (a `control.*` error), the `message` agentd gets is the shell's fixed Chinese text, followed by `（helper: <reason>）` when the helper's error carries one (the helper's own fixed English sentence, at most 200 characters, such as a combo box that must be clicked before it takes a value, or a control that did not take the focus); the card in the top bar still shows the user the fixed text alone.
- The model sees one block of text: the first line holds the app identifier, window number, snapshot number, the focused line number (`focused`), the line number under the user's pointer (`pointer`), whether it is truncated, and whether it is a diff; then the `tree` verbatim, one control per line, indented with tabs, the number at the start of a line being its `element_id`; when `mode` is `diff`, `~` before a line means changed, `+` new, `-` gone; selected text, if any, is written on the last line. `elements` and all positions (including the window's screen rectangle) are withheld from the model.
- agentd's `ComputerControlClient.snapshots` keeps, by `snapshot_id`, the `target` and `element_id → {bounds, actions, role, enabled}` of the latest 16 snapshots, `bounds` in window coordinates; `element_rect(snapshot_id, element_id)` gives agentd the control's window rectangle and the `target`, and None when not found. Any `desktop_act` clears the table, and the new snapshot it returns (or the one read again on `user_acted`) goes in, read the way the snapshot acted on was.
- `desktop_act`: `press`, `set_value`, `type` and `select` take an `element_id`; `click`, `right_click`, `double_click`, `scroll` and `drag` given an `element_id` have agentd send the control's center as window `x`, `y` (`drag`'s start) to the shell, or take window `x`, `y` directly; `drag` also takes `to_x`, `to_y`; `key` and `insert_text` take an optional `element_id` and act on the keyboard focus without one. With neither, or when the control has no position in the snapshot table, it returns `invalid_arguments` and nothing is sent to the shell. For the coordinate actions (`POINT_ACTIONS`) the shell also requires the window not to have moved.
- Waiting for the window to settle after an action (`settle` in the shell's `host.ts`, constants in `computer-control.ts`): once `control.act` succeeds the shell reads the window at once and then every `SETTLE_STEP_MS` (300 ms), each read with the snapshot acted on as `previous`, its text setting and no image; it stops when two reads in a row match (`tree`, `mode`, `lines`, `truncated`, `focused`), after `SETTLE_MAX_MS` (1000 ms) at most. While the last read shows a busy signal it waits up to `SETTLE_BUSY_MAX_MS` (5000 ms), and once the signal is gone it again needs two matching reads. The busy signal is a `progress indicator` or `busy indicator` line (AXProgressIndicator and AXBusyIndicator on the Mac, ProgressBar on Windows); a read the app does not answer in time (the helper's `ax_timeout`, as while a context menu opens) is waited out the same way, and only when none answers by `SETTLE_BUSY_MAX_MS` is the act `native_error`; a line a diff marks `-` does not count, and an indicator that was there before the action and did not change has no line in the diff, so it does not count either. The helpers keep snapshots for 15 seconds; when the snapshot acted on has expired or been pushed out, the reads return the whole tree.
- The result of `desktop_act`: `{action_id, effect, verified, snapshot_id, target, tree, mode, lines, truncated, elements, focused, selected_text, pointer, expires_in_s}`, the latter fields as in `desktop_observe`; `tree` is the diff against the snapshot acted on (the whole tree when the window is truncated), and `snapshot_id` is the new live snapshot, which the next action or verify uses directly without observing again. The model's text has an `effect …` line before the observation text. While the window settles: Stop or `desktop_cancel` answers `stopped`; the user's own input gives only `{action_id, effect, verified, target, user_acted: true}` (the action was done; the reads are voided with that interruption), and agentd reads the window again as under "Taking over" above; a window gone answers `target_changed`. A `user_acted` result also carries a `user_acted yes: …` line for the model, saying the user just used the mouse or keyboard and the action may not have run.

### Desktop bridge limits

- Only native apps are supported; a browser target returns `browser_driver_required`.
- Press, coordinate actions, keys, typed text and a combo box's value need the front: the helper activates the app and raises the target window (AXRaise, AXMain, the app's AXFrontmost) and acts once it is the main window of the front app within 1 second, else `foreground_required`; a coordinate action also waits within that second until the control hit at each point belongs to the target window (AX calls it focused before the window server puts it on top), and is `occluded_target` only when it stays covered; select, AX text insertion and a plain value do not raise. Coordinate actions check that the hit control, and keys that the keyboard focus, belongs to the same window.
- Each observation's text tree holds at most 800 lines and 24000 characters; past that output stops and `truncated` is set. Selected text is at most 500 characters. The AX read takes about 1 second and a single AX IPC call 50 ms. Screenshots cover only the target window, as PNG of at most 2.5 MB; sensitive image content is not masked automatically.
- Password and secure controls (never read or filled), system secure input, app and title blacklists, and Agentic Complex's own windows all block. Only layer-0 windows are taken; the system's permission, login, and password dialogs are not among them. Text always masks common credentials, email addresses, and phone numbers, but not every kind of sensitive content can be recognized. AX text is low-trust data.
- Snapshots expire after 60 seconds (`SNAPSHOT.seconds`), and an action uses up all old references; failures and timeouts are never replayed. Actions are at least 250 ms apart (both helpers' `control_act_gap_ms`; the shell no longer refuses actions as too close together, since every action waits at least 300 ms for its window to settle before it returns).
- The helper's `control.listen` sets up the local endpoint, which takes connections from the same OS account only: on macOS a socket in a 0700 directory under `<support dir>/run/`, with the peer's UID checked; on Windows a named pipe whose DACL admits this user alone, with the client's SID checked. This does not isolate against malicious programs in the same OS account.
- These rules constrain only the desktop bridge. The CLI's own shell and other MCP abilities stay under its own sandbox and approval settings.

### Wiring

`app/electron/src/common/computer-control.ts` and `app/electron/src/main/control/{host,shell}.ts` manage the plug-in switches, refusal rules, snapshots, and interruptions; the macOS executor is in `app/helpers/mac/Sources/HelperCore/{Control,ControlListen}.swift` and the Windows executor in `app/helpers/windows/src/{ops_control,ops_control_ui}.cpp`. Without agentd's `--computer-control-socket` no MCP is injected. Codex gets a per-process `mcp_servers.agentic_complex_desktop`, Claude a temporary 0600 `--mcp-config`. The session's own permission mode is unchanged.

Turning it off: turn the switch off in settings and the executor refuses from the next request on; to stop at once, use 停止 (Stop) in the top bar of the main window. System permissions need not be revoked; to revoke everything, turn off the matching Agentic Complex permissions in System Settings.

### Synthetic window acceptance

`agent/computer-control/ControlFixture.swift` is a standalone AppKit window with only test text, an input field, a button, and a result label; it opens no user files or accounts. First compile it with `swiftc -framework AppKit` into a standalone `.app` (the bundle ID must be `local.agenticcomplex.controlfixture`) and start it, then run:

```sh
python3 agent/computer-control/acceptance.py \
  --support-dir /absolute/test/support \
  --exercise-fixture
```

Enable Computer Control in settings first. The script returns at once and exits with 2 when refused; it never loops or waits. It writes synthetic text → reads it back in full → refuses an old snapshot → presses the test button with AXPress → verifies the result in a new observation → cancels the task. Without `--exercise-fixture` it runs read-only checks. The script targets only this fixed window and touches no user app.
