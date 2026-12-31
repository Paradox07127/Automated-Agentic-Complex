# Repository and runtime architecture

[简体中文](overview.md)

**Agentic Complex** is an experimental desktop character and personal agent app for macOS on Apple silicon and Windows x64. Both run the same shell, web UI, agentd and character packages; only the platform helper and the renderer are written once per system. The Electron shell manages windows, the tray, and child processes; the control panel and desktop panels are its web windows. A native helper provides platform services such as system permissions, screen reading, capture, and push-to-talk. `agentd` handles character conversations, tasks, memory, and tool calls. The Metal host on macOS (or the Vulkan host on Windows) loads rendering and animation assets from the character library. By default the built-in Breeze engine synthesizes speech on this computer (download or import a voice model in Features › Voice first); another voice engine or an external TTS service can be used instead. Without a usable voice engine, replies are shown as text only.

See the [product guide](../product.en.md) for features and interaction design.

## Top-level directories

| Directory | Contents |
|---|---|
| `app/` | `electron/` is the Electron shell: windows, the tray, child process supervision, the agentd client, the C3 link, and the web bridge; see [shell](shell.en.md). `helpers/mac` is the platform helper `ac-helper`, written in Swift (protocol C12), and `helpers/windows` its Windows counterpart `ac-helper.exe`. `Resources/` holds `parent_watch.py`, which ships with host. `packaging/` contains `release.json`. The build entry point is `build_app.sh`. |
| `web/` | The React and TypeScript UI that runs in the Electron shell's windows, bundled into `web-ui`; see [web UI](web-ui.en.md). |
| `agent/` | `agentd/` contains the Python character agent. See [agentd](agentd.en.md). |
| Renderer (not in the public repository) | The macOS Metal host `metal-avatar-host` and the Windows Vulkan renderer `efw.exe` are private components: their source is not public, and the programs ship only in releases. The desktop renderer serves live preview to Electron's native addon over a Mach port on macOS and the C3 link on Windows. The renderer interfaces are C1, C2 and C3. |
| `characters/` | Character package tools: import (`agentic_complex_build/`, entry point `build.py`), native package packing (`packaging/`). External tools generate character packages. See [Character package tools and motion generation](characters.en.md). |
| `motion/` | The motion generation service, an HTTP service that generates a motion from a text description. See [Character package tools and motion generation](characters.en.md#motion-generation-service). |
| `mocap/` | The video motion capture service (off by default; its code ships in the app, its runtime and models are the downloadable component `service.mocap`): an HTTP service for following a dance live from the screen or a window, taking motion from a video, and capturing hands and facial expressions. See [Character package tools and motion generation](characters.en.md#video-motion-capture-service-optional-add-on). |
| `voice/` | Patches and build scripts of the voice engines that ship with the app (`gsv/`, `breeze/`) and the MLX gsv service (`mlx/`). See [Speech synthesis service](voice.en.md). |
| `protocol/` | Interfaces between components: the process protocols C1, C2, C3, C6, C8, C9, and C12, the shared file C10, `ui-bridge` (app host ↔ web UI), and the character library format. It contains registries, validators, and test fixtures. |
| `tools/` | `dev/` provides the Dev Console, `qa/` gates and path checks, `release/` releases, packaging, and gate receipts, `platform/` GPU locking and signing, and `report-server/` the service that receives error reports. See [Development](../development.en.md) for commands. |
| `docs/` | Current architecture, development, and design documentation; `manual/` is the source of the in-app manual. |
| `docs-site/` | The Astro project that turns `docs/` into the documentation site and the in-app manual. It holds no text of its own; the site opens on `docs/index.md`, and `docs/README.md` is only the index GitHub shows. |
| `private` | Local content, not in the public repository. |

Git excludes these generated or machine-local directories.

| Directory | Contents |
|---|---|
| `.local/cache/` | Temporary gate files, GPU locks from `tools/platform/gpu-lock.sh`, and `personal-agent-runtime/` prepared for release builds by `tools/release/release.py`. |
| `.local/pi-runtime/` | Node dependencies for the Pi SDK. In a source checkout, `agent/agentd/character_agent/harness/pi_config.py` resolves them. |
| `app/build/` | Release output under `releases/` as configured by `output_root` in `release.json`. |
| `app/helpers/mac/.build/` | SwiftPM build directories. |
| `app/electron/node_modules/`, `app/electron/dist/` | The Electron shell's dependencies and build output. |
| `web/node_modules/`, `dist/`, `dist-docs/`, `test-results/`, `playwright-report/`, `.shots/` | Web dependencies, builds, and test artifacts. |
| `agent/.venv/` | agentd's Python environment; release builds take the interpreter and dependencies from it. |

## Runtime processes

```mermaid
flowchart LR
  W[Web UI] <-->|ui-bridge| C[Electron shell]
  C <-->|C12| X[ac-helper]
  C <-->|C6 endpoints| A[agentd]
  C <-->|C3 host IPC| H[metal-avatar-host]
  C <-->|PreviewTransport frames| P[Operator page preview]
  A -->|C1 performance intents| H
  A -->|C2 speech stream| H
  A <-->|speech requests and audio| T[Voice engine or TTS service]
```

- The web UI calls the main process's operations through `window.agenticComplex`, installed by the preload. It can request agentd routes directly only through `agentd.request`, gated by `protocol/ui-bridge/routes.json`.
- The Electron shell starts agentd. The desktop `metal-avatar-host` process also draws the Operator page preview.
- External TTS services and the OpenAI-compatible model API are not part of the app; the code of the motion generation and mocap services ships with the app, and ones running elsewhere can be used instead. Each is described by one `services.<id>` in config.json (`tts_api`, `tts_openai`, `tts_breeze`, `motion`, `mocap`, `llm`), which the Features page and Settings › AI Engine edit. A service connects in one of three ways: off, a direct address, or a local command. Under a local command the Electron shell uses `parent_watch.py` to run `command`; the motion generation and mocap services also have their default, Built-In (`app`), where agentd runs the installed component `service.motion` or `service.mocap`; these processes exit with the app. In a new release install, the external TTS services are off (speech uses the built-in Breeze engine by default); the motion generation and mocap services are set to Built-In, and the two features that use them are off. Fields and validation are in the [shell](shell.en.md#external-services).

The agentd entry point, `agent/agentd/server.py`, leads to three layers. `daemon/` supplies `AgentdServer` and its startup sequence, and `api/` supplies the HTTP `Handler`, which checks tokens and dispatches requests using `route_registry.py`. The domain packages are `sessions/`, `observation/`, `personal/`, `character/`, `voice/`, `components/`, `plugins/`, `models/`, `motion/`, `mocap/`, `live/`, `traces/`, `play/`, `tool_gateway/`, `brain/`, and `character_agent/`. The `infra/` layer handles SQLite storage, token files, and state paths. See the [agentd code layout](agentd.en.md#code-layout) for details on each package and the files kept at the root.

See the [tool gateway](tool-gateway.en.md) for authorization by tool path, release of desktop access, the effect ledger, and tool registration.

## Release builds

`bash app/build_app.sh` invokes `tools/release/release.py`, which runs `build_components.py` and `package_app.py`. The result is `Agentic Complex.app` and, in `components/` beside it, the archives of the components downloaded separately. See [release components and installation](../components.en.md) for the component list, installation, and missing-component behavior. A checkout without the renderer source builds an app with no renderer component and no preview; characters then show as text only.

| Location | Contents |
|---|---|
| `Contents/MacOS/` | `AgenticComplex` (host component, the Electron main executable), `ac-helper` (host component, the platform helper) and `AgenticComplexMetalAvatar` (renderer component, built as `metal-avatar-host`). |
| `Contents/Frameworks/`, `Contents/Resources/app/` (the shell's `package.json` and `dist/`), `parent_watch.py`, `AppIcon.icns` | Host component. The icon is present on builds that include UI art. |
| `Contents/Resources/components/<ID>/` | `component.json` manifest, with a `payload/` directory for components other than host and renderer. |
| `Contents/Resources/distribution.json` | Distribution identity, layout, port, and build version. |

The Windows x64 program directory is assembled into an `Agentic Complex\` directory by `tools/release/package_windows.py`; see [releases · Windows portable directory](../../tools/release/README.en.md#windows-portable-directory).

The external TTS service is deployed separately.
