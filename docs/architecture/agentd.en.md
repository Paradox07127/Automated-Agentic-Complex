# agentd

[简体中文](agentd.md) · [Documentation index](../README.en.md)

agentd is the character-side background service. It is written in Python 3.12 and listens on 127.0.0.1 only. It reads the Claude Code and Codex session logs and receives the Claude approval hook, keeps the multi-session registry and the focus, brokers Claude's approvals, pushes behaviors and intents to the character process, and runs the character's conversations, tasks, memory, and observation. HTTP routes are registered in `route_registry.py`; tool authorization is in the [tool gateway](tool-gateway.en.md).

## Overview

- Dependencies are in `agent/agentd/requirements.txt` (the `httpx` HTTP client and `PyJWT` for OIDC checks).
- agentd sees the user's own Claude Code and Codex sessions by reading their session logs. The only hook is the optional Claude Code approval hook the user installs with `tools/install_hooks.py` (see "Hook installation"). Apart from **Uninstall** under **Claude Code Desktop Approvals** on the Features page, and removing that hook while **Agent Sessions** is off, agentd does not change `~/.claude` or `~/.codex`.
- The shell starts it through `app/Resources/agentd_launcher.py`; to run it standalone, run `agent/.venv/bin/python3 agent/agentd/server.py --port 48820 --state-dir /tmp/agentd-state --no-exit-with-parent` from the repository root (without `-I`; avoid port 48800, which the shell's agentd uses).

## Code layout

A new module goes into the domain package it belongs to; the root holds only files that something outside the package finds by path or by top-level module name. The code has three layers: the entry point `server.py` → `daemon/` and `api/` → the domain packages → `infra/`. Domain packages do not import `daemon/` or `api/`; `infra/` imports none of the layers above it.

| Package | Contents |
|---|---|
| `api/` | The HTTP `Handler` (`api/handler.py`: the `parse_request` checks, and `_dispatch`, which hands a request to the owner of its route in `route_registry.py`); mixins and route modules split by URL prefix, for example `hooks`, `sessions`, `memory`, `episodes`, `observation`, `context`, `speech`, `diag`, `character`, `settings`, `plugins`, `inbox`, `stack`, `voice_models`; `views.py` holds the views and field checks shared by `api/` and `daemon/`; `integration.py` holds the `/integration/*` routes for outside agents; `play.py` the `/play/*` routes; `scene.py` the `/scene/*` routes |
| `daemon/` | `main.py` (startup order, serve loop), `arguments.py` (the command line) and one `start_*.py` per part it starts; `AgentdServer` in `agentd_server.py`; mixins split by concern, for example `announce`, `turns`, `speech_control`, `context`, `switches`, `ingest`, `character_switch`, `rituals_glue`, `memory_sync`, `tracing`, `diagnostics`, `lifecycle`; the desktop's unread and recent messages (`inbox`) and card stack (`stack_view`); the writer of `agentd-error.jsonl` (`error_record`); shared constants in `constants.py` |
| `infra/` | SQLite storage, schemas and reset policy (`store`), private IPC token files (`tokens`), OS credential storage (`secrets`), state paths (`paths`), HTTP requests to the motion and capture services (`service_http`), local time in prompts (`localtime`), platform differences (`platform/`) |
| `sessions/` | Event normalization, the session registry, approvals and danger rules (`approvals`, `danger`), own sessions and dispatch (`own`, `dispatch`, `tasks`), session digests, the harness ledger and day summaries |
| `observation/` | The attention timeline and blacklist, capture and image description (`capture`), privacy and consent (`privacy`), the one judgement of what the user is doing, with the user's presence and the character's stage (`user_now`), the window and sessions it goes with (`activity`), the desktop timeline (`timeline`), desktop presence, spatial behavior and facing |
| `personal/` | Fact memory, personal episodes, chat history and conversations, reminders and work set for later (`timed.py`), the good morning and birthday greeting, work memory |
| `character/` | The behavior tick and her mood (`behavior`), whether she may speak, ring and look now (`moment`, which every caller asks), whether a line of one kind may be said now (`gate`), all she says on her own (`thoughts`, which `signals` tells of coding sessions and repeated work), interaction presets (`interactions`), numbered events for the shell (`feed`), character bindings, the motion graph, and mod-settings routes |
| `voice/` | C2 speech relay (`speech`), clause splitting (`clauses`), voice source, voice test |
| `components/` | Downloadable components: the catalog (`index`), the store of installed components and its install jobs (`store`); the routes are in `api/components.py` |
| `plugins/` | The user's own declarative plug-ins: `plugin.json` checks and what agentd derives from them (`manifest`), the installed packages, their switches and settings and the import staging (`store`), an action run as one line of hers (`actions`); the routes are in `api/plugins.py`. The built-in plug-in switches are `infra/plugins.py` |
| `models/` | ChatGPT sign-in (`model_auth`), model settings (`model_backends`), usage and cost (`usage`), the capability snapshot (`capabilities`) |
| `motion/` | Motion catalog, generation and import (including ZIP import), motion settings, the `/motion*` routes, and the clip chooser (`chooser.py`) |
| `mocap/` | Video motion capture: the service client and capture orchestration (`service`), starting and stopping the local component `service.mocap` (`installed`), settings and the `/mocap/*` routes; see [Video motion capture service](characters.en.md#video-motion-capture-service-optional-add-on) |
| `live/` | Desktop or window collaboration the user starts: the session (`session`), the realtime model connection (`realtime`, `provider`), request dispatch (`router`) and the `/live/*` routes; ordinary chat and background observation never pass through it |
| `traces/` | T1 trace format checks (`trace_format`) and storage (`trace_store`); a `POST /trace/events` batch from the shell holds at most 200 events (`trace_store.BATCH_MAX`), and a larger one gets 413 `{"error": "too_many"}` with none of its events stored |
| `play/` | Games the user plays with the character: twenty-one rules, the game state machine and her play (`blackjack`), pure logic; the one game in progress, in memory only (`table`), which `api/play.py` serves on `/play/blackjack` while the `card_game` plug-in is on |
| `tool_gateway/` | The tool gateway; see the [tool gateway](tool-gateway.en.md) |
| `brain/` | The "mouth": character cards, lore and the default character by id (`characters`), card rendering (`persona`), keyword lore (`lorebook`), handing lines to the character AI Engine (`provider`), inline markers, deterministic commands (`parser`), outbound masking (`egress`) |
| `character_agent/` | The main character conversation and swappable AI Engines; see "Character AI Engines" |
| `tools/` | Standalone scripts: `install_hooks.py`, the desktop-control MCP facade for own sessions `computer_use_mcp.py`, the outside-agent CLI `agentic_complex.py` |
| `tests/` | unittest tests, fake CLIs (`fakes/`), fixtures (`fixtures/`), and the shared `support.py` |

### Root files

The root has 12 `.py` files; something outside the package finds each one by path or by top-level module name:

- `server.py`: the entry point; `app/Resources/agentd_launcher.py` starts it by path.
- `codex_hook_forward.py`: the hook forwarder; the command `tools/install_hooks.py` writes into the user's Claude Code settings calls it by path.
- `c1.py`: C1's constants, and which behaviors compete for her body.
- `route_registry.py`: the HTTP route registry; `protocol/tools/gen_routes.py` imports it to generate `protocol/ui-bridge/routes.json` and the web UI's `agentd-routes.generated.ts`.
- `control_panel.py`: control-panel routes for conversations and own sessions (`/conversations*`, `PUT/DELETE /sessions/<id>`).
- `character_tool.py`, `motion_tool.py`, `outfit_tool.py`: the character package, motion and outfit tools that the shell runs by script path. The release Python runs with `-I`, so these scripts add their own directory to `sys.path`.
- `model_tool.py`: turns the user's own 3D model into a character package; the shell's import runs it by script path and installs the result with `character_tool install --model`.
- `character_library.py`, `resource_store.py`: character library checks and publishing, copy-on-write; the build scripts in `characters/` import them as top-level modules.
- `fsutil.py`: atomic whole-file replacement.

### Development conventions

- Imports are absolute (`from observation.blacklist import X`); relative imports exist only in `character_agent/harness/`. When you move a module, update its callers; leave no forwarding module behind.
- A new HTTP route is one `Route(...)` entry in `REGISTRY` in `route_registry.py`: a route `Handler` answers itself takes `owner=SERVER` and `action` (the `Handler` method name); any other owner answers through that module's `route()`. Afterwards run `python3 -I protocol/tools/gen_all.py --write` from the repository root.
- `parse_request` checks the token against the route's `tokens` in the registry: a path not in the registry gets 404, a wrong token 401.
- The character list, cards, and lore all come from the character library (`Repository` in `brain/characters.py`).

## State directory and tokens

`--state-dir` holds the token and discovery files (`hook.token`, `ui-runtime.json`, `events-runtime.json`). The three tokens are separate:

- The hook token is for hooks; it cannot submit approval decisions.
- The ui token is for the shell and reaches the UI routes.
- The events token is for the character process and reads only `GET /events`, `GET /state`, `GET /speech`, and a generated motion's `GET /motions/<id>/meta`, `/keys` and `/tracks`.

Any process of the same user can read these files; this is not a sandbox.

The card of a Claude Code session in a terminal expires after 55 s (`HOOK_TIMEOUT` in `sessions/approvals.py`, 60 s, minus 5 s), which must be shorter than the PermissionRequest hook timeout in the Claude config; the request then goes back to the terminal and Messages keeps one line. Cards of her own work, of a dispatch and of an own session have no deadline: they wait until the user answers or the work is over.

## Shutdown

On SIGTERM, SIGINT, or exit of the process that started it (`--exit-with-parent`, on by default), agentd shuts down in this order:

1. It stops taking work: `POST /sessions*`, `POST /say` and Claude's PermissionRequest hook return 503 `{"error": "shutting_down"}`; read endpoints work as usual.
2. It withdraws every pending card (a waiting hook gets `{}`).
3. It interrupts busy own sessions and stops every own-session process, waiting at most 5 s in total. Each own-session process runs in its own process group, and the stop signal goes to the whole group, so child processes the CLI started end too.
4. It waits for the turn that is ending, closes the AI Engine and stops the server, then closes the observation stores after the threads that use them, the voice, motion capture and the error log. The order is the list in `shutdown_cleanly` (`daemon/lifecycle.py`); a part that fails or takes 2 s or longer is logged and the next one follows.

## Models and credentials

- `model-settings.json` stores connection settings and credential references. `chatgpt-auth.json` stores the install identity, account registrations, scopes, and expiry. Provider keys, OAuth tokens, and the motion and TTS service tokens use the login Keychain on macOS and current-user DPAPI on Windows. Both JSON files live under `--state-dir` and are written atomically with mode 0600. HTTP read endpoints and the UI never return credentials. The motion generation service token and the compatible API key belong to the endpoint agentd started with (`--motion-url`, `--llm-url` with `--motion-ssh-host`, `--llm-ssh-host`): when it differs from the last start, agentd deletes that credential first.
- Without saved settings the provider is `chatgpt`. A saved change affects later requests only.
- ChatGPT subscription: sign-in happens in the system browser; the callback checks state, PKCE (S256), the ID token, and the nonce. Inference is allowed only when the grant includes `chatgpt.tokens.use.direct`. Refreshes are serialized per connection under a file lock. Subscription tokens go only to `https://api.openai.com/v1`; Codex app login files are never read or reused. Signing out tries to revoke the remote refresh token.
- OpenAI and compatible APIs: the base URL must be https, or http on the local machine (localhost, 127.0.0.1, ::1). The output limit defaults to 4096 tokens and can be set to 128–32768. DeepSeek uses the fixed official address `https://api.deepseek.com` and needs a key.
- Own Claude and Codex work sessions keep the sign-in their CLIs manage; model settings do not change them.

## Storage

agentd keeps these stores under `--state-dir`. It opens the first three whichever features are on; a feature that is off writes nothing new, and what it stored can still be read and deleted.

- `agentd.sqlite`: what the user must not lose: conversations, memory, reminders, tasks, projects, reports, the ten-minute summaries and the usage of each day. An update migrates it in place (`infra/store.py`) and never empties it; the tables it changes are first copied to `agentd.before-update.sqlite`, which stays for 14 days.
- `activity.sqlite`: trace events and screen records. Another version starts over empty. A deletion commits here first, then in `agentd.sqlite`.
- `character-agent/runs.sqlite`: one `character_runs` row per model run: state, times, purpose, AI Engine, model and usage. A run that sorts memories, and the facts a chat turn noted, also keep the text they were read from (`detail`) for 48 hours, or until something it quotes is deleted.
- `attention.sqlite` and `timeline.sqlite`: app use, and the one record of what the user did, read and typed (kept 24 hours), there once a feature that uses them was on.

Locks taken together are taken in the order `runs.sqlite`, `agentd.sqlite`, `activity.sqlite`, then the consent (`observation/privacy.py`).

## Usage and pricing

Usage is recorded per day, model, and purpose in `model_usage` in `agentd.sqlite`, with a channel breakdown per row; a background task is `background_job`. The daily caps of the background purposes count the day's calls in this table plus the calls under way. `budget.model` in `GET /diag/state` gives totals, `by_call`, `by_channel`, `usage_missing` (calls with missing or incomplete usage), and `pricing_unverified` (calls with complete usage whose pricing conditions cannot be verified).

- Direct Anthropic API: a call is priced only when the model rate is known, usage and cache writes are complete, and the response confirms the standard service tier, standard speed, and the global or us region; the us region costs 1.1 times as much.
- Direct DeepSeek API: with complete usage, a call is priced at the Flash or Pro rates for input, cache hits, and output; on weekdays from 01 to 04 and from 06 to 10 UTC the price doubles.
- Catalog cost estimates reported by the Pi AI Engine are used as given. Subscriptions, proxies, and other unknown rates are not priced.

The amounts estimate what agentd can verify; they are not provider bills. External CLI sessions are not counted.

## Redaction

- agentd does not check text against original game lines at run time; the build tools check them when a character package is built.
- Window titles, window text, input records and the selection quoted with a message, all from the shell, are masked as they enter agentd: what is stored, logged and compared is the masked text; the exclusion list is judged by the title as it was. The text tree and the selected text of `desktop_observe` are masked here too, whatever the setting.
- Before text goes to a model it is masked again (the `redact_sensitive` setting, on by default, which the masking on entry follows too): the user's own words, tasks and answers go as written, but task titles, stored quotes, trace events and what is passed on to a coding session lose keys and labeled passwords; screen content, observations and her lines sent again lose API keys, tokens, private keys and labeled passwords, those in connection strings too, email addresses, phone numbers, bank card numbers, Chinese ID card numbers and US Social Security numbers. Only international numbers with a + and mainland Chinese mobile numbers (with or without 86) count as phone numbers; other numbers without a +, such as landlines, are not masked. Mask counts per kind are kept for the diagnostics page.

## Characters and conversation requests

- `--character <id>` picks the character at startup; without it agentd uses the library's `default_character`. When her package does not load, agentd starts without a character and `not_loaded` of `GET /state` says who and why; the shell then restarts it with the next character that loads. `damaged` lists every package of the library that does not open, with the reason; one that cannot be read just now is not in it. While running, `POST /character` changes the character; the shell calls it once the new character is on the screen. agentd does not store the character; the shell passes `--character` on restart.
- Cards and lore have one source: the character library passed with `--character-catalog`. Without that argument agentd reads `AGENTD_DEV_CATALOG`, and failing that it has no library and starts without a character, as with an empty library. Cards, lore, and the default character are never rewritten when read.
- The card (`<id>/persona.json`, 10 sections) renders into the system text. The system text also lists her memories of the user, newest first, up to 6000 characters. Each turn adds keyword-matched lore entries (`<id>/lore.json`: world, relations, events, with a token budget), and the live context.
- Approvals in the live context: each pending card gives its session, tool, summary, and time left; cards that ended within 600 s (at most 3) give their result.
- Live material and low-trust memories are marked as material, not instructions. Chat history stores the user's own words; text they had selected is stored apart as the turn's `quote` and does not count as said by them. A new session gives the model the user's last 8 messages with their replies, plus what she said on her own in between (not counted in the 8; 8,000 characters at most, the oldest dropped first); pokes, greetings and ready-made lines are left out.
- Sessions, the attention timeline, and memory are shared across characters.

## Voice

- `--voice-provider` picks the engine. An external service's address comes in `--<service id>-url` (`tts_api`, `tts_openai`, `tts_breeze`); the shell passes the one of `services.<id>` in config.json.
- With a saved token, requests carry `Authorization: Bearer <token>`. The token is an OS-stored credential; `<service id>-token.ref` in the state directory (or beside the path `--<service id>-token-file` gives) identifies it (C10).
- TTS URLs may be `http` or `https`. HTTPS uses port 443 by default and verifies the certificate and host name on the first connection and on reconnects; user information in the URL and other schemes are rejected. Plain HTTP is accepted for any host and sends the token and text unencrypted.
- agentd writes each clause's audio from the engine as C2 lines on `GET /speech`; a stream it truncates or that the upstream drops gets a `cancelled` line; when TTS fails before sending any line, agentd sends `speech_failed` on `/feed`.

### Local gsv.cpp engine

- A character whose package voice component carries reference clips (`components.voice.model`, see `protocol/character-library/README.md`) speaks through the local gsv.cpp engine (`voice/providers/gsv_cpp.py`). Local voice needs all three start arguments: `--gsv-server` (gsv.cpp's `gsv_server`), `--gsv-sidecar-python` and `--gsv-sidecar-script` (gsv.cpp's `tools/text_sidecar.py`). Without them these characters are text only. The shell passes them when config.json has `gsv_server` and `gsv_sidecar_script`; in the packaged app the `voice.gsv` component fills in both.
- `voice/providers/gsv_cpp_proc.py` starts the text sidecar on a free loopback port, then `gsv_server` pointed at it without waiting, and then waits for the `/health` of each to be ready. When either process exits, both restart after a backoff. Too many crashes in a row, a `/health` that never turns ready or a program that cannot start leaves the engine failed until the next start. The device is the discrete GPU with the most memory in `gsv_server --list-devices`, else the integrated GPU with the most memory, else the CPU. Both processes get agentd's `--parent-pid` and exit when agentd exits.
- The two processes start only when there is something to say. While this engine file has never spoken on this machine (after the first install or an update), one short line is spoken in the current voice once the base model is ready and its audio is dropped (「你好。」 in Chinese, "Hello." in English, 「こんにちは。」 in Japanese), so the first real line does not wait for the system to build the GPU programs. After the idle time of the setting `voice_unload_after` (5 minutes by default; it can be never) the processes stop and the state turns `cold`.
- Every voice runs on the v5turbo base model, 4 steps and cfg 0; the steps and cfg saved for a character serve a GPT-SoVITS service only. The files of v5dev, once a choice (`gsv-v5dev-*`, about 800 MB), are removed when the base model is complete. When a line's synthesis fails partway, `gsv_server` drops the connection without the last chunk and agentd ends the line as `bad_stream`; `voice.gsv` before 0.1.6 ended it as a whole one, so the shell does not use those.
- The base model registers one voice, `<base dir>/voices/v5turbo/manifest.json`, made of the base model's files alone. Every character uses it; the package's reference clip and its text in each `/tts` decide whose voice it is.
- The shared base model is downloaded by `voice/gsv_base_manifest.json` (pinned to one commit of the gsv.cpp author's Hugging Face repository) to `<support dir>/voice-base/<manifest version>/`. The support dir is the parent of agentd's state directory; the app's is under `%LOCALAPPDATA%` on Windows. An agentd started on another state directory writes nothing into the app's support dir. It starts no download by itself and only goes on with the one the last agentd stopped in the middle of (the `downloading` mark in the folder; a cancel removes it): while the base model is absent replies are text only and `gsv_cpp`'s voice state is `base_absent` (with the total size and the source hosts), on which the desktop voice hint card and the settings ask first; a download starts only when you press **Download** (`POST /voice/base/retry`) and an import only when you pick a folder (`POST /voice/base/import`), either one from that card or **Voice Synthesis** on the Features page; first-time setup offers only the download. The download resumes, checks each file's sha256 and unpacks each `tar.gz` beside it. Like the Breeze models, its files on Hugging Face come from the host the setting `voice_model_source` picks (Hugging Face, hf-mirror.com, or auto); other addresses are taken from the manifest as they are. Until it is done, replies are text only and a desktop card shows the progress.
- agentd builds the base model object at startup (`voice_provider.gsv_base`, which reads its record of checked files; a download the last run stopped in the middle of goes on while the voice plug-in is on), and the `gsv_cpp` provider gets that same object, so the `/voice/base` routes read and manage it whichever engine is picked (the routes are in [Speech synthesis service](voice.en.md), "The GPT-SoVITS base model"). `GET /voice/base` returns `{state, fraction, bytes_done, bytes_total, reason, version, in_use}`; `POST /voice/base/retry` downloads the missing or failed files again; `POST /voice/base/import {folder}` makes no request and copies them from files with the same basename and size up to 4 levels under that folder, checks their sha256 like a download, and fails with `import_missing:<count>` while any are still missing; `POST /voice/base/cancel` stops a running download or copy, which ends `absent` with its partial file kept for the next start to resume; `DELETE /voice/base` removes the current version's base model and answers 409 `busy` while a download or copy runs. While `gsv_cpp` runs, its provider folds the progress, failure or end of the download or copy into the voice state (`_follow_base`); a provider rebuilt on a character switch follows the one under way.

## Components

Optional engines, runtimes and weights can be downloaded from a catalog and removed while agentd runs. agentd only installs and removes them and starts none, except `service.motion` and `service.mocap`, which it runs itself when they are used, from the install on (see [Character package tools and motion generation](characters.en.md)). The shell sees a change of the others at agentd's next launch.

- The catalog is `components-index.json` at `--component-index <url>`: `{"schema": "endfield-component-index/v1", "generated_at", "components": [entry...]}`. An entry has `id`, `version`, `platform` (`macos-arm64` or `windows-x64`), `kind` (`engine`, `runtime` or `weights`), `title`, `description`, `bytes` (archive size), `installed_bytes` (size once unpacked), `url` (an https `.tar.gz`), `sha256` (of the archive), `requires` (`{interface: version}`), `publisher` and optionally `revoked` (a reason).
- An index the server answers 404 for (not published yet) fails with reason `unpublished`, any other download failure with `fetch`, a malformed document with `document`. An entry agentd cannot read (such as a `kind` only a later app knows) is skipped with one log line, and the others are listed. agentd fetches the index only on `POST /components/refresh` (timeout 30 s) and keeps the last good one in memory; a failed refresh keeps it.
- An entry is installable (`installable`) when its platform is this machine's, it is not revoked and this app meets its `requires`; `needs_app` is true when only `requires` is in the way. What an app provides and what counts as met is in [Downloadable components](../components.en.md#5-downloadable-components).
- The store is `--component-store`, by default `components` in the local support dir. `<store>/<id>/<version>/` is a C11 component directory (`component.json` and `payload/`); `<store>/installed.json` maps each installed id to its version. An install downloads the archive with the base-model downloader (resume, retries, sha256, a disk-space check for the archive and the unpacked files) into `<store>/.staging/<id>/<first 12 of sha256>/`, checks that `component.json` exists and is JSON and that `payload/` is a directory, then renames it into place, records it in `installed.json` and deletes the other versions of that id. Failure reasons: `disk_space`, `download`, `sha256`, `unpack`, `manifest:<field>`, `tree`, `io`. A removal drops the id from `installed.json` first and then deletes its directory. What an interrupted download brought stays, and the next install of the same archive goes on with it; a cancel deletes it. At startup agentd deletes the `.staging/` directories nothing touched for 7 days and every directory `installed.json` does not name. A file lock on `<store>/.lock` covers each change of `installed.json`.
- `GET /components` returns `{"store": {"installed": [{id, version, bytes, files, platform, broken}]}, "index": {state, reason, at, url_set}, "available": [entry + {installable, needs_app}], "jobs": [{id, version, op, state, fraction, reason}]}`. `broken` is null, or why the directory does not hold the recorded component (`missing`, `manifest`, `manifest:<field>`); such an entry stays recorded. A job's state is `downloading`, `verifying`, `installing`, `done` or `failed`; it stays listed until the next install of that id; a cancelled one is no longer listed. `POST /components/refresh` fetches the index again; `POST /components/install` `{id, version}` answers 202, 404 `unknown_component`, 409 `not_installable` or 409 `busy` (an install of that id runs); `POST /components/cancel` `{id}` stops a running install and deletes what it brought, and answers 200 or 404 `not_running`; `POST /components/remove` `{id}` removes an installed component, cancels an install of that id that runs, and answers 200 or 404 `not_installed`. Each returns the `GET` body.

## User plug-ins

Built-in plug-ins are `protocol/plugins/plugins.json`; each entry also has `icon`, `section` (`chat`, `tasks`, `create`, `external`, `screen`) and `restart`: a running agentd reads a `none` switch from config.json on `POST /settings/changed` and takes it over (`follow` in `infra/plugins.py`; what else a switch does is in `server.on_switch`), and a `backend` one restarts agentd. The user can add declarative plug-ins of their own: they run no code, and only declare settings rows and actions.

- A package is a folder, or a `.acplugin` (or `.zip`) file of that folder, holding `plugin.json` and an optional icon; at most 64 files and 16 MiB unpacked. `plugin.json` has `id` (`author.name`, matching `^[a-z0-9-]{1,32}\.[a-z0-9-]{1,48}$`; the dot keeps it apart from every built-in id), `name`, optional `description`, `author`, `version` (shown only, never compared), `icon` (a `.png` or `.svg` inside the package, at most 256 KiB), `requires` (built-in ids, `a|b` for either), `settings` and `actions`. A text field is a string or an object of language code to string. Unknown fields are ignored; there is no compatibility field and no hash or signature check.
- `settings[]`: `key` (`^[a-z0-9_]{1,32}$`, unique), `kind`, `title`, optional `description`, `default`. `switch` takes a bool; `select` has `options` `[{value, label}]` and a default among their values; `slider` has `min`, `max`, `step` and a default in range; `text` takes a string of at most 200 characters.
- `actions[]` (1 to 16): `id` (`^[a-z0-9-]{1,32}$`, unique), `title`, `inputs` (of `screenshot`, `selection`, `typed`), `prompt` (at most 4000 characters per language). `{key}` in a prompt is replaced by that setting's current value.
- agentd derives what a plug-in cannot state: `requires` gains `light_ai`, and `screen_reading` when an action takes a screenshot or a selection; `outbound` is `kernel`, plus `shot` for a screenshot and `wintext` for a selection; `cost` is `model`; `permissions` is `screenRecording` when an action takes a screenshot.
- Packages live under `<state-dir>/plugins/<id>/`; `<state-dir>/plugins/state.json` holds `{id: {on, settings}}`, read tolerantly (a missing or wrong value takes its default). An import is unpacked and checked under `plugins/.staging/<token>/`, which startup empties. Every package is checked at install and at the startup scan; one that fails at startup is listed with state `broken` and a `reason`, and disables only itself. A plug-in runs when its switch is on and each `requires` item has a running part.
- `GET /plugins` returns `{"builtin", "user"}`: `builtin` has the state of each built-in id, `{on, runs, unmet, state, account, services}` (`on` is the switch, `runs` is on with every `requires` item met; the fixed facts are in `plugins.json`), and `user` lists the user's by name (`kind: "user"`, `section: "custom"`, `icon` as a `data:` URL or null, `name`, `description`, `author`, `version`, `prompt` (the question of a plug-in made in the app, null for an imported one), `settings` with each row's `value`, `actions` `{id, title, inputs}`, `state` of `off`, `missing_prerequisite`, `missing_account`, `usable` or `broken`, `reason`, `unmet`).
- `POST /plugins` `{name, prompt, reads, plugin_id?}` makes a plug-in of one action in the app (`reads` is `none`, `selection` or `screenshot`; its id is `mine.<8 hex digits>`, and it starts on), or with `plugin_id` rewrites that one, its switch unchanged; it answers with its entry, or 404 `unknown_plugin` when `plugin_id` was not made in the app.
- `POST /plugins/install` `{path}` (absolute) stages a package: 200 `{token, preview}`, the preview being its entry plus `replaces` (null, or for an installed id `{version, added: {requires, outbound, permissions}}`, what the new version needs that the old did not); 400 with one of the error table's `plugin_*` codes, `plugin_invalid_manifest` also with `detail` (the field of `plugin.json`); 404 `not_found`. `POST /plugins/install/<token>` `{confirm}` installs it, on, keeping an old version's settings (`{"plugin": entry}`), or drops it (`{"cancelled": true}`); 404 `unknown_token`.
- `PUT /plugins/<id>` `{on?, settings?}` changes a user plug-in (400 `plugin_invalid_setting`, with the row's key as `detail`, for a value that does not fit its row or a key it has none of); `DELETE /plugins/<id>` removes it and its state. Both answer 404 `unknown_plugin` for a built-in id: built-ins keep their `config.json` switch.
- `POST /plugins/<id>/actions/<action>` `{typed?, quote?: {text, app}, look_window?}` runs the action as one `/say` line of hers in the reply language, the typed text after the prompt, and an action that reads the screen reading the window `look_window`; it answers as `/say` does, 409 `plugin_off` (or `plugin_broken`), or 400 `input_missing` for a declared input not handed over. That line offers her no tool (its tool mode, `plugin`, is in no family's modes) and writes no memory.

## Sessions and focus

Focus priority: awaiting_approval > awaiting_input > error > running_tool > thinking > compacting > subagent > done > background > stale > idle; on a tie the current focus stays.

When the user's own Claude Code session starts a call of its built-in computer use (`mcp__computer-use__*`, whose input `app` is an app name or bundle id), and that app is the front app of the latest heartbeat and its window is in the window scene on her display, her eyes and head glance at that window (`observe`, trigger `session` / `computer_use`, 3 s), and again only when that app's window changes. She does not look while she is hidden, **Read My Screen** is off, Do Not Disturb or the quiet stage holds, the user is in a call or shares the screen, the front app is full screen, observation is paused, or the session is one of her own; she does not speak, point, draw a box or send her unit. Codex's computer use names its app only inside the JavaScript it runs, so it has no target to read and is left out.

Before a greeting (a `proactive` line through the AI Engine), and while the model words a line about a return, something stuck, a result or a long stay, she glances at the front window (the latest heartbeat's, never one on the Exclusion List; without **Screen Awareness**, the window scene's; with both **Screen Awareness** and **Read My Screen** off, none): her eyes and head look at it (`observe`, trigger `speech` / `glance`) and her body turns 15° to 30° toward its side (`face`, more the farther the window; toward the middle of the screen when the window is behind her), both on a 6 s lease. At the model's first token, once such a line is worded, or when a line ends without a token, both are cancelled: her eyes come back to the user and the renderer turns a body no `face` holds back to the front; if agentd does not get to it, the renderer ends both when the lease runs out. She does not glance when that window is not in her window scene, without a `body_state`, or at a level such as guiding, giving way or the quiet stage. Each start, end and skip writes one `glance` event in the greeting's trace. The model's `avatar_face` takes no arguments: it glances at the front window the same way and she turns back when the lease runs out.

## Own sessions

Claude and Codex sessions that agentd opens itself (`POST /sessions` and dispatch):

- Claude: a long-running `claude -p --input-format stream-json --output-format stream-json --verbose --permission-mode <mode> --settings <state-dir>/own-claude-settings-<read_only|workspace_write>.json`. agentd writes the settings (0600), one file per mode; every hook points at this agentd and the PermissionRequest timeout is 30 days, so permission requests raise ordinary approval cards whose `display_session` is `own:<hex>`. In read-only mode (`default`) running a command or changing a file always asks; workspace-write mode follows the `approval_mode` setting (see [Tool gateway](tool-gateway.en.md#asking-before-acting)). An interrupt writes a `control_request` `interrupt`; an interrupted turn is recognized by `result.terminal_reason == "aborted_streaming"`.
- Codex: `codex app-server`; in read-only mode `thread/start` passes only the `read-only` sandbox and the rest follows the user's `config.toml`; in workspace-write mode the sandbox, approval policy and reviewer follow `approval_mode`. `item/commandExecution/requestApproval` and `item/fileChange/requestApproval` open approval cards; allow answers `accept`, allow for the session `acceptForSession`, and deny or cancel `decline`. `item/permissions/requestApproval` and `mcpServer/elicitation/request` also open a card, or are declined outright when the card cannot show the request or it wants a form filled in; other server requests get an error. An interrupt uses `turn/interrupt`.
- The child environment drops the variables that start with `AGENTD_` or `AAC_` and otherwise keeps agentd's (`ANTHROPIC_API_KEY` included); the user's own CLI decides which sign-in it uses.
- An idle process is reclaimed after 10 minutes; the next message reconnects with `--resume <session_id>` or `thread/resume`.

## Hook installation

`tools/install_hooks.py` (standard library only) adds one hook to the user-level Claude Code settings: a synchronous PermissionRequest hook, so Claude's permission requests become desktop approval cards. The cards also need **Agent Sessions** (`coding_sessions`, off by default): while it is off, `/hook/claude` answers `{}` for the user's own sessions, and agentd removes this hook at startup and when it is switched off. Codex gets no hook and asks for approvals in its own UI. agentd sees both tools' sessions through their session logs, not through hooks.

```sh
python3 agent/agentd/tools/install_hooks.py --dry-run     # print what it would change, write nothing
python3 agent/agentd/tools/install_hooks.py               # install; a second run changes nothing
python3 agent/agentd/tools/install_hooks.py --uninstall   # remove only what it added, old hooks too
```

- The group: `{"hooks": [{"type": "command", "command": <one-line command>, "onFailure": "continue", "timeout": 65}]}` appended to `PermissionRequest`. Claude waits for the card; agentd answers within its 60 s approval wait, and when the hook fails Claude shows its own permission dialog.
- `/hook/claude` turns only a PermissionRequest into an approval card. The other hooks of a session agentd runs itself go into the session registry; any other session's non-approval hook gets `{}` and is not recorded.
- Command: `<Python> <agentd>/codex_hook_forward.py --endpoint /hook/claude --timeout 62 --url http://127.0.0.1:48800 --token-file <absolute path of hook.token>`; the forwarder prints agentd's reply, the card's decision. Python defaults to the one running the installer; the token defaults to `~/Library/Application Support/AgenticComplex/agentd/` on macOS and `%LOCALAPPDATA%\Agentic Complex\agentd\` on Windows. `--claude-settings`, `--url`, `--token-file`, `--python`, and `--forwarder` override the defaults.
- With `--hook-script <path>` (the file name must be `agentic-complex-hook` on macOS, `agentic-complex-hook.cmd` on Windows) the command runs that script in place of Python and the forwarder, with the same arguments. The install command the shell gives the user does this, pointing at the script in `<support dir>/bin/`, and the shell rewrites that script before each agentd start to call the current agentd's forwarder, so the hook keeps working when agentd moves.
- On macOS Claude runs the command with `sh -c`, quoted with `shlex`; on Windows the group adds `"shell": "powershell"`.
- It recognizes only its own group: on `PermissionRequest`, with a single command hook that runs the forwarder (or the `agentic-complex-hook` script) with this run's `--url` and `--endpoint /hook/claude`. The user's own keys, groups, and hooks are never touched or reordered; its own older approval group is replaced in place. `--uninstall` removes that group.
- Writes go through a temporary file in the same directory and a rename, keeping the original mode; a new file is 0600. If the JSON cannot be read or has the wrong shape, it exits with 2 and changes no file. `--dry-run` prints the diff of its own groups, a `+ <event>` or `- <event>` line per group added or removed, and their counts.
- **Uninstall** under **Claude Code Desktop Approvals** on the Features page uses `POST /integrations/hooks/disconnect`, which takes only `"claude"` as `target` and answers `{"target", "installed": false}`; `/diag/state`'s `hooks.claude.installed` says whether the Claude Code settings hold the approval hook. The shell hands the install command to the web Features page through `hookInstallSteps` in `app.info`; the command uses the Python the host resolved and `tools/install_hooks.py` in the agentd component.

### Manual hook test

Install the hook into a one-off settings file and point a one-off Claude at it. Claude's default auto mode raises no approvals, so testing approvals needs `--permission-mode default`.

```sh
mkdir -p /tmp/agentd-test/claude && cd /tmp/agentd-test/claude
python3 /ABSOLUTE/PATH/agent/agentd/tools/install_hooks.py --claude-settings /tmp/agentd-test/claude/settings.json \
  --token-file /tmp/agentd-test/state/hook.token
claude --settings /tmp/agentd-test/claude/settings.json --setting-sources '' --permission-mode default
```

Watch:

```sh
UI=$(python3 -c 'import json;print(json.load(open("/tmp/agentd-test/state/ui-runtime.json"))["ui_token"])')
curl -s -H "Authorization: Bearer $UI" http://127.0.0.1:48800/state
curl -N -H "Authorization: Bearer $UI" http://127.0.0.1:48800/events
```

This assumes agentd runs with `--port 48800 --state-dir /tmp/agentd-test/state --plugin-on coding_sessions`.

## Attention timeline

Stored in `<state-dir>/attention.sqlite`. Timeline spans are kept for 7 days, and the per-day tables (`rollup`, `clips`) for 30 days, or less when the setting `history_retention` is shorter. The merge rules follow ActivityWatch:

- A heartbeat with the same data in the same bucket that arrives within 5 s of the end of the previous span extends that span; a gap longer than 5 s counts as unknown and is not filled from the previous state. When the window changes, the previous span extends to the switch time.
- AFK: `idle_s` ≥ 180, a locked screen, or sleep.
- Gaze: the front window counts, unless the user scrolled or clicked over another window in the last 5 s and pressed no key since; then the window under the mouse does; 5 s or more on one window counts as a gaze.
- Window titles and sites go to the mouth and into the activity summaries only with `share_screen_text` on; selected text is recorded with `share_typed_text`, and goes to the mouth only with `share_screen_text` on too.

The blacklist file `blacklist.json` is read and written by `Blacklist` in `observation/blacklist.py`; its default contents are `DEFAULTS` there. A title rule is plain text: a title that contains it, both case-folded, is hidden. `title_patterns` only holds the regular expressions of an earlier version; while one is left, every window is hidden. While `mode` is `allow` (an earlier version read only listed windows) every window is hidden, until the shell has told the user or the user removes it from the list. `/blacklist` belongs to no plug-in: it is read and written with Screen Awareness off too.

## Window content and upload budget

- In a new config `share_screen_text`, `share_typed_text`, `share_screenshots`, and `share_background_screenshots` are all off; granting Accessibility or Screen Recording does not turn content sharing on.
- With window text on and permission granted, the shell sends `POST /context/text` on demand: on app switch, focus change, after typing or scrolling stops, and when idle.
- The whole window is read. OCR needs only text sharing on; it runs in the local helper and agentd receives only the resulting text.
- Before sending text or a screenshot, the shell checks the blacklist, `secure_input`, and private windows and sends nothing on a match; agentd's own drop is a second check. Once a window is found blacklisted, private, or under `secure_input`, agentd sends it no more requests.
- Once the text changed and the window has the focus, agentd decides by a fixed rule (`need_image`) whether it needs an image: it escalates when both AX and OCR yield fewer than 200 readable characters, and for canvas, video, remote desktop, game and graphics design windows however much text there is, and asks for one image per document of a window. After that it asks for another every 5 minutes while the window stays in front, still needs one and the user is there, for the ten-minute summary of that time to look at. With `share_screen_text` off and `share_background_screenshots` on no text comes to judge by, so every front window gets one. After a whole-window read the shell measures, on a grid of 16-unit cells, the share of the window covered by leaf text nodes (nodes with a label or value and no children), and sends it with the window's area as `text_area_ratio` (0–1) and `window_area` on `/context/text` (both or neither; OCR sends neither). A share below 0.35 in a window of at least 640×480 (points on macOS, physical pixels on Windows) escalates too, however much text there is: it catches windows whose sidebars hold lots of text around a canvas, image, video or map. Window events trigger new text reads and explicit requests read on demand.
- Screenshot limits: in any rolling 24 hours at most 1500, what the user asked her to look at and the background's together; a background one also needs at least 5 s since the last.
- What the user did, read and typed is stored once: the `timeline` table of `timeline.sqlite` (`observation/timeline.py`), whole rows for 24 hours. This limit and those of the next two items hold also while the features are off (`expire_stored` in `daemon/announce.py`). The shell's `TimelineRecorder` is the only recorder; it sends windows, clicks, shortcuts, where the input is (`focus`), typed text and selected text to `POST /context/timeline`. agentd writes the window text of `/context/text` into the same table. While `share_screen_text` is off, only `focus`, `text_input` and `selection` are kept, without the window title, the host, the document and the text of controls, and they do not change which window she says is in front. The summaries, the current window, the stuck hint, the search and Review all read this table.
- Each step of the user's coding sessions is one row of `coding_entries` in `activity.sqlite` (`sessions/coding_log.py`): who said it, which tool, and one short line. The text is kept 24 hours and the row 50 hours; the work record is written from these rows. Secrets are masked before a text is cut.
- Screenshots are in `observation_frames` of `activity.sqlite`: the picture for 2 hours, the row for 24. One summary of each ten minutes (`observation/summary.py`, purpose `observation_summary`) reads the timeline's records, at most 4 screenshots of that time and the task list she holds, writes the summary and returns the tasks that changed (title, state `working|blocked|waiting|result`, progress, next step). No other model call is made for tasks.
- The tasks are in `observation_analyses`, separate for each character, and each names the ten-minute summaries it was written from: once one of those is gone, the task is no longer read. A task is given for 8 hours after its last progress. A title the user corrected stays against later summaries until 24 hours pass without work on its task, and a rejected task stays away for 24 hours. A summary written more than 5 minutes after its ten minutes ended updates the list but starts no proactive line.
- There is one judgement of what the user is doing: `judge()` in `observation/user_now.py`, one of `away`, `sharing`, `meeting`, `gaming`, `watching`, `coding`, `typing`, `reading` and `other`, with what shows it (`why`). It is computed from the shell's `/user/coarse` beat, the front window, the browser's current page and the user's correction, never from its own last answer. A new judgement takes effect after it lasted 3 seconds; being away, sharing the screen, a meeting and the user's correction take effect at once. An excluded window or a password field gives no kind, and a correction does not change that. A correction is about the last front window that may be read (the user makes it on the app's own page, which is in front by then), counts only for that window, and does not override being away, sharing the screen or a meeting. While the front window may not be read, `GET /diag/state` gives the judgement of that last readable window.
- A session that waits for approval and a failed command are facts beside the judgement, not activities. `context.activity` in `GET /diag/state` gives the judgement and what shows it.
- `share_screen_text`: the live context includes text received from the focused window in the last 300 s. An image request needs one of two switches, by its reason: what the user asked her to look at (`look`, `look_window`) needs `share_screenshots`, what the background takes (`judge`, `observation_refresh`) needs `share_background_screenshots`, which counts only while Screen Awareness is on. The character AI Engine's model describes the images; while `share_screenshots` is off, a look is refused `vision_off` and the named window's text is asked for instead. Each stored screenshot keeps the switch it was taken under: with that switch off it can no longer be read, and the summaries made from it are deleted. Taking back any sharing permission deletes the stored screenshots, tasks, session steps and every text in the timeline; so does a narrower sharing scope while Screen Awareness is off, but turning Screen Awareness off alone does not.

## Interaction presets

The `interaction_preset` setting (`balanced|active`, default `balanced`) sets how many times a day she may speak up on her own, how fast her routine needs build up, and how likely she is to walk over when the focus moves to another window. It never delays the user's direct requests, stops, or drags, and adds no output tokens per call. `interaction` in `GET /diag/state` returns the actual parameters.

| Preset | Most lines of her own a day `day`: thoughts / long stays / returns / stuck | Need build-up factor `need_rate` | Chance of walking to the focused window `focus_walk_probability` |
|---|---|---|---|
| `balanced` | 30 / 15 / 10 / 5 | 1.0 | 0.5 |
| `active` | 60 / 30 / 20 / 10 | 1.33 | 0.65 |

## What she says on her own

Apart from the good morning and the birthday wish, all she wants to say on her own goes through `character/thoughts.py`. A trigger carries its kind, the event it is about and the material; one event is told once, whatever kind it comes as.

| Kind | Trigger | Who words it |
|---|---|---|
| `back` | A return after 10 minutes away; without news of a coding session, one welcome in 2 hours | The model; the card's `greeting_back` when no model can |
| `stuck` | What is on the screen has been stuck for 2 minutes, or a ten-minute summary finds something stuck | The model |
| `result` | A ten-minute summary finds the result of something the user waited for | The model |
| `comment` | 3 minutes in one window, once a stay | The model |
| `activity`, `started`, `needs_input`, `error` | Another kind of activity; a coding session starts, waits for the user or fails | The model |
| `check_failed`, `session_error`, `turn_done`, `approval_wait`, `run_quiet`, `own_approval`, `repeat` | Ends and waits of coding sessions, work the user repeats | Ready-made text |

- `gate.check` alone says whether she may. When she may not, no model is called: **Only When Asked** is chosen, its group is muted or got a thumbs down today, the day's maximum is reached, or `moment` says the time is wrong.
- What comes at a wrong time waits for 2 minutes (a welcome 10 minutes; a session that ended while the user was away, until the return). `tick` says it one by one as soon as the time is right: every session and every result, else the newest of each group; of the sessions that ended while the user was away, the newest.
- While she is busy (speaks, replies, dances) or words another line, a line the model must word waits. Ready-made text shows at once, with her voice when she is free.
- One event costs at most one model call, and the model may answer with silence. Words that come at a wrong time are kept for the right one.
- There is one delivery: a thought bubble with her voice, and one row in `proactive_log`; what she reported in a conversation leaves its row, which keeps only the time and the kind, when that conversation or the whole history is deleted. A line that got no answer or was closed is only told to the model as material and makes her say no less; a thumbs down rests that group (the same as for a mute) until the next day.
- With **Screen Awareness** off there is no `comment`, `stuck`, `result` or `activity`; the rest works, and its material holds no window, title or app name.

## Body motion preemption

Her body's motions come from the chooser (idle layer, small motions, transitions), the Director (walks, sits, guiding), `[motion:]` in a reply, library motions, the user's clicks, drags and plays, and the give-way. Only Spatial decides what may replace the motion that plays:

- A chooser one-shot clip that plays, a chain before its first loop and a short walk under way are not replaced by a proposal of priority 1 or less. Only the chooser's own one-clip successor at the end of a one-shot follows it with `start: "after_exit"`; a reply motion, a library motion or a generated one (which the renderers cannot hold back) waits in Spatial and goes out once that motion ends or reaches its loop, its expiry moved later by the wait, and a refusal then reaches its caller's receipt.
- Session intents, the Director's activity and the quiet stage's input stay queued meanwhile, and while she gives way standing or her give-way locks her body, and go to the chooser in order afterwards; the return performance takes an intent within its start clip and plays its end clip after it.
- These take effect at once: a drag, the user's play, her local reaction, the card table, the give-way, and guiding of priority 2 or more. The renderer's give-way walk takes her body from the chooser's clip itself; agentd cancels no clip for it and only has the chooser go on from what the base layer actually plays.
- While the front app is fullscreen, the Director treats the stage as quiet: her walks and seats end, and on a quiet stage she walks to the screen edge; the chooser goes on changing her pose in place. No turn and no guide walk is sent.
- The chooser makes no choice Spatial would refuse: it does not advance while she is offstage, at the card table, during the user's play, her local reaction, a standing give-way or while her give-way locks her body; from her reply's generation until she speaks it draws none of its own clips.
- The Director asks Spatial whether a motion that must not be replaced plays before it proposes a walk or a sit. While the last poll left her body to her routine, the Director starts her next activity in the motion step her body comes free, ahead of the chooser's choices, so the chooser's loop is refused `busy` instead of going out and being replaced; the chooser's own sends do not make the Director draw again. Its fidget detours from her held loop and back to the same loop, without leaving the whole chain; with no held loop or no clip to detour to, it plays as a one-shot activity.
- The renderer's receipts end a one-shot: its length counts from `running`, and when no `completed` came 1 s past it, agentd sends `behavior_cancel` (`expired`).
- When she starts to speak, a one-shot that plays finishes before her base pose changes; speech gestures play on the overlay as before.
- While she sits, holds a window edge or makes a short walk, a reply's whole-body motion does not play, and that turn's prompt does not ask the model for `[motion:]`.
- Whether her body can be used follows the renderer's `body_state`: while its `blocks` have `body_locked:give_way`, every proposal that needs her body is refused `give_way`; the chooser frames her bust while `blocks` have `framing_fixed`, else (also without a `body_state`) full; while she turns in place (holder `turn`) the chooser's clips go out as usual.
- The user's changes of her motions are kept once, in `<state dir>/motion-edits/<character>.json` (`motion/edits.py`): the motion switches `switches`, the motions of a trigger `lists`, the blend times `blend` and the chain links `links`, each only where it differs from the package. The chooser lays them over the package it reads, so they outlast a new version of it. They are read and written through `GET` and `PUT /behavior/motion_edits`; the motions page and the motion editor both use it, and the shell passes `links` and `blend` on to the renderer (C3 `set_motion_overrides`). A change plays at once: no package is rebuilt and no renderer restarted. A chain of a motion that is off is no longer drawn; a `required` motion cannot be off. A chain that no motion holds is kept by its first clip. The switch of a motion her package lacks for now stays. The rows `look_cursor` and `drag_sway` are the settings `look_at_cursor` and `drag_inertia`, which the shell keeps in config.json.
- The renderer reports each finished round of a looping clip as `cycle_end`; Spatial keeps its time by it and writes no `trace_events` row for it.
- The renderer's `unsupported` answers, whether she speaks and whether she gives way are each judged once, in Spatial; the Director asks it.

## Consent and lifecycle

- `observation.privacy.ConsentPolicy` is the live consent version shared by collection caches and outbound text. The config named by `--privacy-config` can narrow the startup capabilities; a missing, corrupt, or half-replaced file refuses all sharing. Turning a share off or narrowing its scope clears old caches, pending observations, and related generations, and refuses late results; turning it back on does not restore old caches. The shell syncs consent through `POST /context/privacy/sync`.
- A character reply checks the generation once more right before it opens the model stream; a cancel closes the underlying connection first. A request already sent to the model cannot be recalled, but later clauses, late output, and history appends after the cancel are blocked.
- `sessions.own.SessionRun` covers the startup phase before the CLI handshake. Stop and shutdown both latch the cancel; a process built late is closed.
- `infra.store.DataLifecycle` declares a reset policy for every table in the shared SQLite stores; a new unclassified table makes a reset return 500 `reset_schema_unclassified`. `memory_settings`, `capture_budget`, and `model_usage` are kept, so clearing data neither resets the user's pause switch nor bypasses budgets.

## Character AI Engines

`character_agent/` runs the main character conversation. Ordinary conversation is reasoned, tool-called, and checked directly by the selected AI Engine; outside dispatch the user asks for explicitly still goes through own sessions. The bundled Pi (default), a local Codex, a local Claude Code, and local agents through ACP share one set of product tools, tasks, and semantic services. If the native AI Engine is unavailable, the call fails explicitly. The persona card sets identity and voice; the current tools and grants set what she can actually do.

### Layout

- `services/`: product domain services (storage, tasks, deliveries, workspace, questions, approvals, memory, knowledge, observation and briefs, semantic tasks, settings, capabilities and embodiment); they depend on no other subdirectory of the package.
- `harness/`: each AI Engine's config, discovery, isolation, transport, and client (including Pi's Node process, `pi_runner.mjs`); depends only on `services/`.
- `routes/`: the package's HTTP routes; depend only on `services/`.
- Root: `integration.py`, `engine.py`, `job_runner.py`, `runtime.py`, `run_tools.py`, `presentation.py`, and `pi-runtime/`, which wire the three layers together.

### Data and execution boundaries

- `integration.py` connects the current card, lore, memory, history, episodes, reminders, behavior observations, file scopes, and desktop permissions to the runtime. `engine.py` picks the AI Engine, holds its readiness and sign-in, and opens its sessions; `job_runner.py` runs, resumes and recovers background jobs.
- `runtime.py` manages the lifecycle of character runs, tasks, and checkpoints; agentd starts the command line programs of Codex, Claude Code and the ACP agents itself and speaks each one's protocol over stdio, all on one asyncio thread (`harness/stdio.py`; an error in one engine ends its own session only). `codex_client.py` is the only Codex client: chat, coding sessions, sign-in and the model list share it, and its `granted` alone decides which of Codex's requests get an approval card; when the user allows an MCP server's web page, it opens the page in the browser, or declines when that fails. Chat and coding sessions share `ClaudeCli` of `claude_runner.py` the same way, and agentd serves her tools to Claude Code in the same pipe. An ACP agent calls her tools through a `tool_bridge.py` process. Pi runs in a Node process of its own, `pi_runner.mjs`, which exchanges C8 frames with `pi_transport.py`. However agentd ends, these programs and what they started end with it: a `/bin/sh` guard process sees to it on macOS, job objects on Windows. With `AGENTD_FRAME_LOG` set, `harness/transport.py` appends every message agentd and an engine exchange to that JSONL file (values of keys such as `api_key` and `token`, and the whole user config Codex returns, become `[redacted]`; strings over 262,144 characters are cut; past 64 MiB the file becomes `.1` and a new one starts); a failed write loses that record only. Only the Dev Console sets it; the installed app does not.
- `services/knowledge.py` searches the personal profile and history by source and permission. Dependencies carry versions; once something read is deleted, no longer permitted or hidden, the old context is invalid.
- `services/workspace.py` reaches only the input and output directories the user chose in settings; it accepts only the input files `READ_SUFFIXES` lists (UTF-8 text, PDF, docx, xlsx, pptx and images), which the AI Engine reads with its own tools. `artifact_write` writes only the UTF-8 text formats of `TEXT_SUFFIXES`, and refuses directory escape, symbolic links, and overwriting source files. After a successful run, the files the AI Engine wrote into that run's folder with its own tools (in any format and size, except empty files, hidden files and symbolic links) become artifacts too; a run has at most 100. Each artifact belongs to a run and records its check results.
- `services/store.py` stores its own Run, Event, Effect, and Checkpoint records. The character, product history, long-term memory, and task IDs belong to no vendor transcript; vendor-native sessions do not move between AI Engines.
- Her final answer reuses the existing text, intent marker, speech, playback settlement, and history pipeline; a foreground run checks its results before it delivers the answer.

### AI Engine selection and discovery

- In Settings › AI Engine the user picks the AI Engine, sign-in source, model, and data scope. Without saved settings Pi is used; only when Pi is unavailable does it fall back to a signed-in local Codex. While the account of a saved choice is signed out, another signed-in way to the same account runs instead (between Codex and Pi's ChatGPT connection, or between the in-app sign-in and the CLI's own); it never moves to an API Key billed by use.
- Pi ships with the app; the packaged app finds `node/bin/node` and `pi-runtime/` through `--harness-site harness.pi=DIR`. Codex and Claude Code use local installs only.
- The ACP AI Engine drives a local ACP v1 agent over stdio: `LOCAL_COMMANDS` in `harness/acp_agents.py` names the agents it knows with the command of each, and only those whose command is found on this computer are offered; none is downloaded. A picked one that is no longer found stays picked and reports `acp_agent_missing`. The agent manages its own sign-in and model connection; Agentic Complex's tools reach it over stdio MCP.
- Codex uses the App Server stdio adapter with product dynamic tools; Codex manages its own sign-in and Agentic Complex copies no token.
- Automatic discovery checks only known CLI entry points or an executable the user picked. Version numbers are diagnostic only; at start the adapter checks the SDK interfaces, isolation options, effective config, and actual tools, and returns a specific error when a capability the turn needs is missing, without loosening the tool boundary.
- Discovery results are kept in a file and answered at once; when they are over 10 minutes old, or an executable's real path, inode, size, or modification time changed, a new scan runs in the background. The sign-in state is not asked again within 30 seconds.
- A Codex session with the engine's own tools off has its built-in execution tools, global MCP servers, extensions and Skills disabled, leaves approvals to the user, and has its effective config and tool list checked; `project_doc_max_bytes` is 0, so `AGENTS.md` files in project folders are not read, but the setting does not cover Codex's global `AGENTS.md`. With the engine's own tools on, the user's Codex config applies, except the sandbox, approval policy and reviewer, which follow `approval_mode`.

### Tools, MCP, Skills, and questions

`services/interactions.py` manages persistent questions: asking ends her turn and leaves the question in the conversation; an answer on the card starts the next turn as the user's next words, and waits while she is busy; when she cannot go on, the question comes back with the filled answer and the reason, and the user presses Continue. What the user types or says in the conversation is an ordinary message: the material of the turn lists the work that waits for an answer with her question and its options, and when the message answers it, the model passes it on with `work_manage`. The card then closes; a question of a task goes on in the background, one without a task in the same turn. Otherwise the question and its task keep waiting. Words that the next message replaced, or that failed, before she had begun on them go to the model together with that next message. `services/approvals.py` gives the approvals of her own work to the same `ApprovalBroker`: one card for each thing to approve, withdrawn when its turn or job is stopped or its conversation is deleted. In conversations the AI Engine uses its own tools, MCP servers, and Skills; Pi does so only while **Tasks & Schedules** (`personal_agent`) is on, and then reads the user's own Pi config (see `pi-runtime/RUNTIME.md`); with it off, Pi's chat turns get only product tools. agentd adds no MCP or Skills gateway of its own. Tool authorization is in the [tool gateway](tool-gateway.en.md).

### Tasks, cancellation, and resumption

- Ordinary chat creates no task; its first file or desktop action does. In a chat without a chosen folder, `artifact_write` writes to the app's own folder, and `document_read` asks for the file to be attached with ＋. A task that ends without an error is `succeeded` and waits for no confirmation; it is `failed` when a file or section of the request's `expected_outputs` is missing, or a desktop action was not confirmed, and the reply names what is missing. A finished task also goes on with a note, as a new run; a file its earlier runs wrote counts as written. For a task handed to Claude Code or Codex the note goes to its session: the task is `running` again and its end is reported once more.
- Switching AI Engines cancels the foreground run, invalidates old internal semantic tasks, and closes the old main session; background tasks already started keep their original AI Engine and continue.
- An engine process ends after 15 idle minutes (`IDLE_SECONDS` in `harness/transport.py`); the next line starts a new one and sends it the history. It is started ahead of time (`POST /chat/prewarm`) when agentd starts, after an AI setting changes, and when the user opens the chat page or Quick Input, starts typing or presses the talk key; while it runs, that request restarts the 15 minutes.
- While the foreground is busy, what the user types or says is answered by a side session, which besides reading can set reminders, run the focus timer and propose memories, and whose engine process is started ahead once the foreground run has used its first tool and closes with that run. The user's next words cut a side answer that has begun; one that has not said a word yet is still finished (only as text when they talked over it). What the user says is also sent into the foreground run (`steer`), so the foreground model sees it after its current tool call (Claude accepts it only while a tool runs; when refused, only the side reply remains). Temporary conversations are not sent.
- Continuing from a task card gives the same task ID a new run ID; the new AI Engine reads the product checkpoint and reads earlier output through `artifact_read_previous`. A change in knowledge dependencies, character, or scope refuses the resumption; something read from the screen that only reached its 24 hours does not, unless an app was excluded or a sharing switch taken back since. A last run with an unconfirmed desktop action does not: the ledger acknowledges it, and the prompt says that step may already have been done and to look at the screen first; a desktop action is never replayed automatically.
- Proactive greetings use the selected AI Engine with knowledge reads open; gift turns can additionally request facing and read receipts, but get no file, desktop, memory, or background work permissions. Temporary conversations cannot write files or act on the desktop and write no long-term history.
- What comes later is one table (`timed` in `agentd.sqlite`, `personal/timed.py`): each entry tells the user something (`does` is `tell`) or has her do work (`work`, needs Tasks & Schedules on), at a moment, at a clock time on days of the week, or after an event (a session ends, an approval has waited some minutes). The character adds, lists, changes, snoozes, completes, pauses, resumes, runs and deletes entries with the one tool `timed`, at once and without a card; a delete returns what it removed, so it can be added again. `daemon/timed_work.py` looks once a second for what is due: a reminder more than 10 minutes late is missed; work more than 6 hours late, or due while the plug-in is off, is not done that time, with the reason in `last_error`. Starting work and moving its entry on are one commit, so nothing is done twice. Clock times follow the system time zone. All of this works only while the app runs.
- `focus_start`, `focus_status`, and `focus_stop` start, read and end the focus session on the user's own words ("focus with me for 25 minutes"): while it runs only urgent notices reach the user, and at its end she suggests a break with a count-only recap. They are offered only while `light_ai` is on, never on her own lines.

### Background jobs

- A stable `job_id` identifies the work; each resumption creates a new `run_id`. Asynchronous results are committed after comparison with `expected_run_id`, so an old run cannot overwrite a newer one.
- One foreground turn, two background execution slots, and one quiet semantic slot are managed separately. Cancelling ordinary chat cancels no other work; revocation and shutdown share one invalidation path.
- The user's original request is user input; work splits the model generated are observation material. Background work cannot fan out recursively or widen the original scope.
- A chat handles her work with two tools (`services/work.py`). `work_start` hands a piece over, to herself in the background or to the user's Claude Code or Codex (`engine`); `work_manage` reads it, passes a word into it, or stops it. The material of each turn lists recent work with its `work_id`; without one, the tool acts only when a single piece can be meant, and otherwise returns the candidates for her to ask about.
- A word for running work joins the current run through `steer`. When the engine takes none, or the run ends before it read the word, the job runs once more with it and is done only after that. A Claude Code or Codex session always goes on with it after its current turn; a word not sent yet is kept in its task and is deleted with the turn that said it. For work that waits for the user's answer, the word is the answer; done, failed and stopped work goes on with it. Only the user can press an approval card.
- The first use of a folder shows one card. The user's yes is kept as a workspace grant (`WorkspaceService.allow_folder`), with whether the engine may only read or also change; after that, work in the folder and in the folders inside it starts at once, until the user revokes it on the Features page. A revocation interrupts the Claude Code and Codex sessions that work inside it, and each turn of such a session checks the grant again before anything is sent (`scope_revoked`). A yes to one piece of work alone lets that piece go on.
- Switching `personal_agent` off first closes `TaskLedger.open`, then withdraws the cards that ask to start work and stops the sessions and jobs. Every way to begin a piece reads it and answers `plugin_off` while it is closed. What paused this way goes on when it is switched on.
- When work she handed over (background jobs, scheduled tasks, Claude Code and Codex tasks) is done, fails or is cut off by an app restart, `_tell_work` in `daemon/announce.py` tells the user: once for each end (`DeliveryService.told`), in her own words, in the conversation of that work. Mute, Do Not Disturb, a meeting and hiding her decide only about her voice; for the last three the `line` event carries `quiet`, and the desktop shows no bubble. The line waits while she or the user speaks; while the user is away, the screen is locked, the computer sleeps, or a video or a game is in full screen, it is written and said once the user is back or done (`Moment.waits`). Without a usable model, without permission to give a session's content to one, or when the user hides that session, a ready-made sentence is written. When another character is present, the line is only written into the conversation of the character who handed the work over.
- Work handed off from a screen collaboration belongs to the current topic and is reported there.

### Daily and weekly reports

- `services/worklog.py` writes a day in one model call, from the day's ten-minute summaries, coding session summaries, conversation episodes and the tasks she did herself in the background; a week is written from its days. Without material no model is called. A report is a row of `day_summaries`: one sentence, the progress of each project, what is still open, and suggested next steps. The same row is the work memory of the chat: what each project got done today and what is still open, or the last report of the past 7 days while today has none.
- Each stretch of a coding session has one session summary (`session_summaries`). `GET /memory/projects` lists each project with its progress of each day, its number of sessions and the next steps its last session left; `GET /memory/sessions` lists sessions by `day` or by `project`.
- From the set time of the system time zone (09:00 by default) it writes the day before, and up to 7 days back; a week waits for its days. After a failure it tries again every 10 minutes, 3 times in all. Today's row is refreshed as material arrives, at most 6 times a day, and is not listed as a report.
- Each report names its sources and the permissions it used. It is deleted, with the week that contains it, when a source is deleted, a permission is withdrawn or a window is excluded; it stays when a source only changes. A dismissed report leaves an empty row and is not written again. Reports are kept at most 30 days. Pausing memory does not stop them.

### Memory and generation log

- The main conversation uses `memory_propose`; the product verifies explicit requests, verbatim evidence, and the current version. Automatic extraction, the ten-minute summary, image understanding, and what she says on her own all run on the selected AI Engine through `SemanticService`, with no fallback to a separate model API. Each kind of work gives the JSON Schema of its answer: Claude Code (`--json-schema`) and Codex (`outputSchema`) keep to it themselves, and for the other engines it goes into the prompt; an answer in the wrong form is asked for once more. Only the user's daily limit and the daily share of each kind of background work limit their usage.
- A whole user utterance, or the text of an explicit memory request, can become a user assertion, and what she inferred is marked as an inference; both take effect at once and are stored with their quote (`quote:<date>:<words>`, masked, up to 200 characters); only its date is kept when the message does not hold the quote, once the fact was corrected, and once the turn was deleted, with its conversation or the whole history. A correction or deletion touches that one fact, not the replies, tasks and reports that used it; on a deletion, a task that read it and is under way or waits for an answer stops, and goes on without it when told to; a line of her own that is written and not yet said is dropped and written anew. The batch pass during the day writes episodes only, no memories. How the user is called is kept through the `name` kind of `memory_propose`, whose quote must be words of the current message that hold the title.
- After 04:00 each day, `MemoryPipeline.run_day` gives the model the ten-minute summaries of the previous calendar day and the day's text and voice turns with the current character, together with the existing memories. In one pass it extracts what is worth remembering about the user, and picks one or two matters from the summaries as episodes: a single mention or sighting is enough, and what it keeps takes effect at once. Each memory names the episode, permissions and windows it rests on, and is deleted when the episode is forgotten, a permission is withdrawn or a window is excluded. Each day is read once; days missed while the app was not running are caught up, at most 7 days back.
- `MemoryPipeline.commit` commits episodes, facts, and source cursors in one transaction while it holds the memory lock; if the material was cleared or invalidated, everything rolls back.

### Continuous observation

`services/observation.py` is the resident understanding service: native AX walks run in time slices and resume, full text and tree nodes are stored in content-addressed chunks, screenshots keep their pixels, and OCR keeps text with coordinates. The ten-minute summary reads its pictures and keeps the tasks up to date (see [Window content and upload budget](#window-content-and-upload-budget)). The main conversation has `observation_changes`, `observation_image`, and `observation_refresh` while the switches let the screen be read, and reads the text with `knowledge_read`; `refresh` only requests a capture and never clicks, types, scrolls, or activates a window.

### New AI Engine adapters

An adapter implements `stream(prompt, system_prompt, history, cancelled, run_id, tool_handler)`, which yields the events `ready`, `text_delta`, `tool_started`, `tool_finished`, `result`, and `error`, plus `interrupt`, `invalidate`, and `close`. `tool_started` uses the `args` field and `tool_finished` uses `result`; both keep the real `tool_call_id` and go to the product services through `tool_handler.call_with_context`. Cancellation must not block on a tool lock that waits for user consent; late tool writes are checked again against the run and generation. An own-session resume mechanism must never be the only copy of product memory.

A new adapter also states its model and provider range, entry version, credential source, whether tool limits can be verified, the cancellation protocol, whether cost limits are supported, and its packaged dependencies and licenses.

### Limits

- File deliveries support only the UTF-8 text formats in `TEXT_SUFFIXES` of `services/workspace.py` (documents, data, config, logs, source code, and scripts); no Office files or images.
- Internal image understanding hands images to the selected AI Engine through `observation_image`, granted per turn; logs keep only the read event and a hash.
- The product desktop tools are Agentic Complex's own text and AX bridge, not Claude's or Codex's Computer Use; `desktop_task` is described in the [tool gateway](tool-gateway.en.md).
- Codex supports no hard dollar budget.
- Settings show `capabilities.features`; an implementation flag does not replace checking versions, accounts, and real tasks.

## Pi AI Engine

The Pi AI Engine uses a pinned `@earendil-works/pi-coding-agent` (version in `character_agent/pi-runtime/package.json`) and needs Node 22.19.0 or later. The lock files, license manifest, isolation, and budget rules are in [`pi-runtime/RUNTIME.md`](../../agent/agentd/character_agent/pi-runtime/RUNTIME.md), which every install copies into the runtime directory.

To install the runtime for a source checkout:

```sh
python3 agent/agentd/character_agent/harness/pi_install_runtime.py \
  --destination .local/pi-runtime --npm /absolute/path/to/npm --platform darwin-arm64
```

`dist/index.js` exports only the names `pi_runner.mjs` uses; to use another name from Pi, add it to `EXPORTS` in `pi_install_runtime.py` and install the runtime again. Pi's command line, interactive mode and loading of TypeScript extension files are not in the bundle.

A release puts a standalone Node distribution and Pi, bundled by esbuild from this locked npm tree, into the `harness.pi` component (`node/bin/node`, `pi-runtime/node_modules/@earendil-works/pi-coding-agent/dist/`, third-party notices merged in `pi-runtime/THIRD-PARTY-LICENSES.txt`); release packaging locks the Node version and archive SHA256, keeps Node's original LICENSE, and checks its dynamic libraries. When an explicit runtime root is given, the resolver never falls back to developer paths. Claude and Codex use the CLIs installed on the user's machine.

## Tests

From the repository root:

```sh
export AGENTD_DEV_CATALOG="$PWD/agent/agentd/tests/fixtures/characters/current.json"
agent/.venv/bin/python -I -m unittest discover -s agent/agentd/tests -p 'test_*.py'
```

`AGENTD_DEV_CATALOG` points at the synthetic test character library (placeholder personas, no game content). Each character's source tree is in `agent/agentd/tests/fixtures/characters/sources/<id>/`; `packages/<id>/<version>.acchar` is generated from it and committed, so do not edit it by hand. The test support module `agent/agentd/tests/support.py` repacks the packages from `current.json` on import (it writes only on a change); after changing a source file, run the tests once and commit the regenerated `.acchar`.
