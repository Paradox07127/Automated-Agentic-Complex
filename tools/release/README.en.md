# Releases

[中文](README.md)

The output of `build_app.sh` is in `app/build/releases/<timestamp>-<commit>/`. `release_dir` below is the name of this directory:

```sh
bash app/build_app.sh
codesign --verify --strict --deep "app/build/releases/${release_dir}/Agentic Complex.app"
```

- `build_app.sh` is the sole macOS release entry point. It reads the [release profile](#release-profile). The final JSON line includes the path of the app and, when there is one, of the DMG. `sign_bundle.sh` signs every binary in the app first; then Velopack's `vpk pack` (channel `osx-arm64-stable`, or `osx-arm64-beta` with `--channel beta`; no .pkg) packs `Agentic Complex.app` into `releases/`: the full `.nupkg`, `AgenticComplex-osx-arm64-stable-Portable.zip` and the update feed. vpk adds `UpdateMac` and `sq.version` to the app, so vpk signs the outer bundle with the Developer ID, notarizes it and staples it. The `Agentic Complex.app` in the output directory is the one unpacked from that Portable.zip; the first-install `Agentic Complex.dmg` is made from it too, and the DMG itself is signed, notarized and stapled. With `--skip-notarization` no DMG is made, and the release before is not downloaded for a delta package. `components/` in the output directory holds the components the app does not carry. Besides these there are only JSON build receipts. `tools/release/publish_github.py` publishes both platforms' `releases/` with `vpk upload github` as one release tagged `v<version>` (a regular release on the stable channel, a prerelease on the beta channel; the app checks the channel picked in Settings › About › Update Channel: Stable reads regular releases only, Development prereleases too, and until one is picked the channel the build was packed with), then uploads the DMG. With `--downloads` a run also uploads the component archives of `components/` beside each `releases/` to the one fixed release `downloads`, which the app downloads them from. Release packaging does not make the motion capture and motion generation components: add a new version of either with `--component <entry>`.
- See [release components](../../docs/components.en.md) for the components, installation, and what happens when components are missing.
- **Windows**: `tools/release/package_windows.py` builds the `Agentic Complex\` directory on Windows and `vpk pack` makes the installer and portable zip; see [Windows portable directory](#windows-portable-directory).
- A build needs a commit on `main` and no uncommitted shipping sources (`releasable` in `release.py`; Windows packaging uses it too). An upload also needs that commit to have passed the development, Mac and Windows profiles: `publish_github.py` checks this with `unpassed` in `release.py` before each upload. A package for your own use (`--skip-notarization`, or a profile without `notary_keychain_profile`) cannot be uploaded.
- The build only produces artifacts. For installation, quit the running app and follow the [installation instructions](../../docs/components.en.md#2-install-and-run). Settings and data live in `~/Library/Application Support/`.
- After installation, launch the app and run `python3 -I tools/qa/live_routes.py`. It makes GET requests to each UI-readable route against the real data store. A successful installation check reports zero failures in the summary.
- See [packaging internals](#packaging-internals) for the packaging tools and where each part of the app bundle comes from.

## Release profile

- `python3 -I tools/release/release.py --print-profile` prints the path of the profile in use: the file `AAC_RELEASE_PROFILE` names, else the checkout's `private/release/release.json`, else the public `app/packaging/release.json`.
- `output_root` is the parent of the default output directory. `character_catalog` names a character library's `current.json`, used only by the artifact smoke test (it opens the default character) and not packaged; it is `null` in the public profile.
- The public profile ships no character library. Its `ui_art` is the app icon and emblem in the repository, `app/packaging/ui-art`: the sources are the SVGs in `app/packaging/ui-art-src/`; after an edit, run `python3 -I tools/release/render_ui_art.py` to remake the PNGs, `AppIcon.icns` and `AppIcon.ico`.
- A profile's `game_ui` names the game's UI art directory, which the app ships as its pages' `game-ui/`; it is never in the repository, and the public profile has none. A profile that names a missing directory builds an app without that art.
- A profile's `props` names the card table's props package file `cardtable.acchar`, which packaging writes as the downloadable component `props.cardtable` (entrypoint `package`, `cardtable.acchar` in its payload), on Windows too. Raise `PROPS_VERSION` in `build_components.py` whenever the file changes, or no installed copy updates. It is never in the repository, and the public profile has none. A profile that names a missing file makes a release without that component.
- A profile's `game_materials` names the table of the game's character materials, which the outfit import draws a mod's parts by when they use another character's material. The app ships it beside the importers on macOS and Windows. It is never in the repository, and the public profile has none: without it such a part keeps the material of the mesh it replaces, and the import says so.

## Release notes

The body given to `publish_github.py --notes` is both the GitHub release page and this version's mail in the app's Mailbox.

- The page shows Chinese and English. Japanese stands whole in one comment: GitHub hides it, and only the mail of the Japanese interface shows it.
- At most 20 entries for each language, one sentence each where possible, and only changes a user notices. Delete a section with nothing in it.
- “Before you update” holds only what the user has to do for this version. “Known issues” holds only what is new in this version; lasting ones go on their page of the manual.
- `--publish` adds the download table and the link to the commits; do not write them. They stay out of the mail.
- `mail:` holds the mail's title. Each language's part starts at its `lang:` mark, and the Japanese one ends with a line `-->`. `--publish` refuses a body that lacks one of these or has more than 20 entries in a language.

```markdown
<!-- mail: 中文标题 | English title | 日本語の件名 -->

<!-- lang:zh -->
## 更新前

## 新功能

- **……**：……。

## 改动

## 修复

## 已知问题

<!-- lang:en -->
## Before you update

## New

- **…**: ….

## Changed

## Fixed

## Known issues

<!-- lang:ja
## 更新する前に

## 新機能

- **……**：……。

## 変更

## 修正

## 既知の問題
-->
```

## Preparing the harness runtime

To prepare the `harness.pi` and Python dependency cache without building an app; `directory` in the final JSON line is where it is:

```sh
agent/.venv/bin/python -I tools/release/harness_runtime.py
```

Build the voice text frontend's two wheels first (this needs the network and a C compiler; on Windows run it in an MSVC x64 environment). They go to `.local/cache/voice-frontend-wheels/<platform>/`:

```sh
agent/.venv/bin/python -I tools/release/build_voice_wheels.py
```

It goes to `.local/cache/personal-agent-runtime/<key>`, which the release entry uses too, and prepares itself when it is not there. The key comes from the contents of the lock files, so a change to any lock is a new directory. A directory gets that name only once it is complete, and one that is there is taken as it is. `--cache` names another parent directory.

On Windows pass `--python` with a CPython 3.12 `python.exe`; the default is macOS's `agent/.venv/bin/python`. See [harness runtime](#harness-runtime) for its contents.

## Upgrading Electron

1. Change `electron` in `app/electron/package.json` and its lockfile.
2. In `app/packaging/electron-runtime.lock.json`, change `version` and the version in `archive` and `url`.
3. Copy the hash of the `*electron-v<version>-darwin-arm64.zip` line of the new `SHASUMS256.txt` into `sha256`, and the hash of the `*electron-v<version>-win32-x64.zip` line with the new `archive` and `url` into `platforms.win32-x64`. Download both archives once, compute their SHA256 yourself, and commit only when both agree.
4. Check both versions before rebuilding the shell.

## Build a release

- The build needs a commit on `main` with clean shipping sources. The checked-out commit and its shipping sources must stay unchanged through the build.
- Put Node.js 24.22.1 or later on PATH and prepare any UI art required by the release profile. The build stops when a required input is missing. [Release profile](#release-profile) says which profile the release reads.

```sh
bash app/build_app.sh                    # Build the app
bash app/build_app.sh --check            # Check release inputs without building
```

- `--output <directory>` selects a new output directory. The default is `app/build/releases/<timestamp>-<first-eight-commit-characters>/`.
- `--build-version <version>` sets `CFBundleVersion` and the versions of host, renderer, web-ui, and agentd. The default is the build timestamp.
- Each step prints the seconds it took when it is done. On success, the final JSON line has `release_ready: true` and gives the app path in `app`.

The output directory contains the following.

| File | Contents |
|---|---|
| `Agentic Complex.app` | The app and the components it carries |
| `Agentic Complex.dmg` | The first-install disk image; absent with `--skip-notarization` |
| `releases/` | Velopack's `.nupkg`, portable zip and update feed |
| `components/` | The archives and catalog entries of `voice.gsv` (and `props.cardtable` when the profile has `props`) |
| `release-receipt.json` | Commit, layout, component references, entries of the downloadable components (`downloads`), provenance of the harness runtime, source fingerprint, whether it may be published (`publish`), smoke-test results, and the seconds of each step (`seconds`) |
| `source-manifest.json` | Packaged source files and source fingerprint |
| `artifact-smoke.json` | Artifact smoke-test results |

Mach-O files in component payloads are signed once during component assembly and copied byte-for-byte into the app. App signing skips `Contents/Resources/components/`.

## Packaging internals

### Release tools

The release entry point is `bash app/build_app.sh`, which calls `tools/release/release.py`. The tools in `tools/release/`:

- `release.py`: the mainline release. It checks main, uncommitted product sources, the gate verdicts a public package needs and the UI art, builds the web UI, the Electron shell and the Swift binaries (helper, renderer), then calls `package_app.py`, signs, runs the artifact smoke test, and writes `source-manifest.json` and `release-receipt.json`.
- `package_app.py`: assembles `Agentic Complex.app` and its components.
- `build_components.py`: stages each component's payload before signing and writes its `component.json` after signing; those `DOWNLOADS` names go to `components/`, not into the app.
- `component_manifest.py`: writes component manifests.
- `component_index.py`: writes component archives, their entries and `components-index.json`.
- `harness_runtime.py`: prepares the harness runtime (Python dependencies, Pi, Node, `rg` and `fd`); see [harness runtime](#harness-runtime) below.
- `source_fingerprint.py`, `gate_receipt.py`: which files the release is built from (`shipping_path`: what ships plus the release tools), their source fingerprint, and the gate receipts `tools/qa/gate.py` writes.

### Release profile keys

`release.py` builds `app/electron` (`npm run build`) and `app/helpers/mac`, and assembles the host from the locked `Electron.app`. It reads these keys of the release profile:

| Key | Default | Meaning |
|---|---|---|
| `product_name` | `"Agentic Complex"` | `productName` of `Resources/app/package.json`, plus `CFBundleName` and `CFBundleDisplayName`. The app directory stays `Agentic Complex.app` |
| `app_version` | `"0.3.5"` | `version` of `Resources/app/package.json` and `CFBundleShortVersionString` |

The other keys are in [release profile](#release-profile).

### Electron runtime

The host is assembled from Electron's official macOS or Windows release, not from `app/electron/node_modules/electron/dist` (`npm ci --ignore-scripts` does not download it). `tools/release/electron_runtime.py` fetches the archive that `app/packaging/electron-runtime.lock.json` names for the running platform (`darwin-arm64`, or `win32-x64` on Windows), checks its SHA256 and unpacks it:

```sh
python3 -I tools/release/electron_runtime.py
```

The default cache is `.local/cache/electron-runtime/`. The archive is unpacked into `electron-v<version>-<platform>-<first 12 of the archive's hash>/`, which gets that name once it is complete and is then taken as it is, with `Electron.app` and the release's license files. On macOS unpacking uses `/usr/bin/ditto`, which keeps the framework symlinks and executable bits that Python's `zipfile` drops. The Windows zip has no links and is unpacked with `zipfile`; its root holds `electron.exe`, its DLLs, `resources/`, `locales/` and the license files.

The lock's top-level fields are the `darwin-arm64` entry; `platforms.win32-x64` gives `archive`, `url` and `sha256` of the Windows asset of the same release, and the other fields are shared.

| Field | Meaning |
|---|---|
| `schema` | `endfield-electron-runtime/v1`; any other value is rejected |
| `version` | Electron version; must equal `devDependencies.electron` in `app/electron/package.json` |
| `platform` | Platform of the top-level entry, `darwin-arm64` |
| `archive` | Asset file name, `electron-v<version>-<platform>.zip` |
| `url` | Asset URL; only `https://github.com/electron/electron/releases/download/` is accepted |
| `sha256` | SHA256 of the archive, copied from the release's `SHASUMS256.txt` |
| `platforms` | `{"win32-x64": {"archive", "url", "sha256"}}`, with the same rules as the top-level fields |

The upgrade steps are in [upgrading Electron](#upgrading-electron).

### Host assembly

`stage_electron_host` in `package_app.py` takes `Electron.app/Contents` whole:

- It renames `MacOS/Electron` to `MacOS/AgenticComplex` and removes `Resources/default_app.asar` and `Resources/electron.icns`.
- It removes the `.lproj` folders of languages other than Chinese, English and Japanese, and writes the usage strings in the matching language into those it keeps as `InfoPlist.strings`.
- The bundle ids of Electron's helper apps start with the distribution id instead.
- It adds `Resources/app/` (`package.json`, `dist/main.mjs`, `dist/preload.cjs`, `dist/native/preview.node`, `tray/`), `Resources/parent_watch.py` and `MacOS/ac-helper`.
- `Info.plist` keeps Electron's keys except `ElectronAsarIntegrity`, the icon and every `*UsageDescription`, then takes the distribution identity, the app's own usage strings and the build keys.

### Fuses

Before the staged app is signed, `tools/release/flip_fuses.mjs` turns off the `RunAsNode`, `EnableNodeOptionsEnvironmentVariable` and `EnableNodeCliInspectArguments` fuses with `@electron/fuses` (a devDependency of `app/electron`, so `app/electron` needs `npm ci --ignore-scripts` first) and leaves every other fuse at Electron's default:

```sh
node tools/release/flip_fuses.mjs "<output>/Agentic Complex.app"
```

On macOS the fuse wire is in `Contents/Frameworks/Electron Framework.framework/Electron Framework`. The script prints the fuses read back as one JSON object (`file`, `version`, and `fuses` mapping each fuse name to `enabled`, `disabled` or `removed`); it fails when the framework has no fuse wire. It does not re-sign; `sign_bundle.sh` signs the whole app right after. The development Electron in `app/electron/node_modules` is never flipped.

### Entitlements

`tools/platform/sign_bundle.sh` passes the files in `app/packaging/entitlements/` with `--entitlements` only when the identity is a Developer ID Application certificate (hardened runtime on). It matches the path below the app's `Contents/` (or below a component payload); the app itself uses `main.plist`. Apple adds entitlements only to executables; shared libraries, frameworks and in-process plug-ins inherit those of their host executable ([Hardened Runtime](https://developer.apple.com/documentation/security/hardened-runtime)). No file grants `com.apple.security.get-task-allow`, which notarization rejects ([Resolving common notarization issues](https://developer.apple.com/documentation/security/resolving-common-notarization-issues)).

| File | Signed path | Origin |
|---|---|---|
| `main.plist` | the app (`Contents/MacOS/AgenticComplex`) | osx-sign `default.darwin.plist` without camera, bluetooth, print, USB, location and photos; plus Apple Events |
| `helper.plist` | `Frameworks/* Helper.app` | `main.plist` without audio input and Apple Events: the pages record nothing, and only the main process starts `osascript` |
| `helper-gpu.plist` | `Frameworks/* Helper (GPU).app` | osx-sign `default.darwin.gpu.plist` |
| `helper-renderer.plist` | `Frameworks/* Helper (Renderer).app` | osx-sign `default.darwin.renderer.plist` |
| `helper-plugin.plist` | `Frameworks/* Helper (Plugin).app` | osx-sign `default.darwin.plugin.plist` |
| `node.plist` | `node/bin/node` in the `harness.pi` payload | Node's `tools/osx-entitlements.plist` without `get-task-allow` |
| `python.plist` | `bin/python3.<minor>` in the `runtime.python` payload | empty |
| `ac-helper.plist` | `MacOS/ac-helper` | the platform helper records audio and sends Apple events itself; it and the app both carry those keys |
| `renderer.plist` | `MacOS/AgenticComplexMetalAvatar` | empty |

The osx-sign files are taken at commit `ca7726ffb7da556a20ba95ab9c013049afdda6fb` ([entitlements](https://github.com/electron/osx-sign/tree/ca7726ffb7da556a20ba95ab9c013049afdda6fb/entitlements)); its `src/sign.ts` picks them by path: `(Plugin).app`, `(GPU).app`, `(Renderer).app`, else `default.darwin.plist` for the app and a plain `Helper.app` alike. Node's file is taken at tag `v24.24.0` (the runtime locked in `app/packaging/node-runtime.lock.json`, [osx-entitlements.plist](https://github.com/nodejs/node/blob/v24.24.0/tools/osx-entitlements.plist)); Node's own `tools/osx-codesign.sh` signs `bin/node` with it, `--options runtime` and `--timestamp`.

| Key | Files | Meaning |
|---|---|---|
| [`com.apple.security.cs.allow-jit`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.allow-jit) | main, helper, helper-gpu, helper-renderer, helper-plugin, node | May create writable and executable memory with `MAP_JIT` |
| [`com.apple.security.device.audio-input`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.device.audio-input) | main, ac-helper | May record audio with the microphone |
| [`com.apple.security.automation.apple-events`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.automation.apple-events) | main, ac-helper | May ask the user's permission to send Apple events to other apps |
| [`com.apple.security.cs.allow-unsigned-executable-memory`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.allow-unsigned-executable-memory) | helper-plugin, node | May create writable and executable memory without the `MAP_JIT` restrictions |
| [`com.apple.security.cs.disable-library-validation`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.disable-library-validation) | helper-plugin, node | May load plug-ins or frameworks that are not code signed |
| [`com.apple.security.cs.disable-executable-page-protection`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.disable-executable-page-protection) | node | Turns off all code signing protections at launch and while running |
| [`com.apple.security.cs.allow-dyld-environment-variables`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.allow-dyld-environment-variables) | node | May be affected by dynamic linker environment variables |

### Harness runtime

A release has one harness: Pi, in the `harness.pi` component. No Claude Agent SDK, Codex package or Claude or Codex CLI is packaged; Claude and Codex run through the CLI installed on the user's machine. No user credentials are packaged.

- The Python packages are installed from `agent/agentd/requirements-character-agent.lock` and `app/packaging/requirements-content.lock` (numpy for the VMD importer) with mandatory wheel hashes. Every platform wheel carries a second `--hash` (the `win_amd64` cp312 wheel); `pywin32` (used only on Windows) is pinned with `; sys_platform == "win32"` and skipped on macOS.
- Preparation always installs Pi's locked npm tree (without lifecycle scripts), bundles it with esbuild, and adds the official standalone Node binary. Node's version and SHA256 are pinned in `app/packaging/node-runtime.lock.json`: its top-level fields are the `darwin-arm64` tarball, and `platforms.win32-x64` gives `archive`, `url` and `sha256` of the official `node-v<version>-win-x64.zip`. On macOS the version and Mach-O library checks reject a Homebrew launcher; on Windows only the version is checked.
- `rg` (ripgrep) and `fd`, which Pi's grep and find tools run, come from the archives on their GitHub release pages, whose addresses and SHA256 for both platforms are pinned in `app/packaging/search-tools.lock.json`; only the program and the licence files of each are kept. agentd puts their folder last on Pi's PATH, so the user's own `rg` and `fd` win.
- After `npm ci` the installer bundles what `pi_runner.mjs` uses with esbuild into `@earendil-works/pi-coding-agent/dist` (whitespace and syntax minified, names kept) and removes the rest of `node_modules`, leaving the `@aws-sdk`, `@smithy` and `@google` provider SDKs out of the bundle; beside it, Pi's package directory keeps only `package.json` and `docs/codemode.md`, which the codemode tool's description tells the model to read.
- The preparation tool uses a temporary installer venv and adds neither pip nor packages to the developer interpreter. A prepared directory records the source-lock hashes; a link that leaves the directory fails the preparation. Packaging copies site-packages from the prepared, hash-locked wheel installation, skipping the parts in `SITE_UNUSED` in `build_components.py`. A package upgrade that moves a listed path fails the build with `site_unused_path_missing`. In `runtime.python`, `site-packages/startup.zip` holds the source and bytecode of pure Python startup dependencies. The adjacent `startup.pth` adds it to the import path. `certifi` remains on disk alongside its certificates.
- The voice text frontend (the segmentation and G2P packages of gsv.cpp's text sidecar) installs by `app/packaging/requirements-voice-frontend.lock` into the prepared runtime's `voice-site` and ships in `voice.gsv/payload/text-frontend/site/`, which the text sidecar adds to its path; packages both sides need ship once, in `runtime.python`. It installs without dependency resolution (`--no-deps`): `g2p-en` declares the GPL package `distance` but never imports it. No Korean packages are included. `jieba` and `pyopenjtalk` have only sdists on PyPI; `tools/release/build_voice_wheels.py` builds their wheels into `.local/cache/voice-frontend-wheels/<platform>/` (`darwin-arm64` or `win32-x64`). `app/packaging/voice-frontend-wheels.lock.json` pins their versions and the address and sha256 of their sdists; preparing fails with `voice_wheel_missing` when the wheel of that version is absent. The voice.gsv component ships the text sidecar itself (`text-frontend/tools/text_sidecar.py`).
- Original dependency licence notices stay inside their packages. `release-receipt.json` records the runtime's provenance, every component reference and the layout.
- Payload paths: Node is `harness.pi/payload/node/bin/node`, Pi is `harness.pi/payload/pi-runtime` with `rg` and `fd` in its `bin/`, and the licences of Node, `rg` and `fd` are in `harness.pi/payload/licenses/`. A prepared Windows runtime keeps the zip layout (`node/node.exe` and `node/node_modules/npm`), and the installer venv's interpreter is `Scripts\python.exe`.
- `--check` on the release entry is read-only: it reports the layout and whether the dependency cache is prepared. A normal build prepares the cache when needed. The stand-alone commands are in [Preparing the harness runtime](#preparing-the-harness-runtime).

### Windows portable directory

`tools/release/package_windows.py` assembles the build outputs into `Agentic Complex\`, then Velopack (`vpk pack`) makes `Setup.exe`, the `.nupkg` files, a portable zip and the update feed; nothing is signed. `--commit` names the commit the package is built from, `--publish` marks a package that may be published, and `--trial` marks a trial package that is not on `main`; all three go into `<output>/release-receipt.json`.

`tools/release/publish_github.py` uploads both platforms' packages to one GitHub draft. It reads the `release-receipt.json` beside `releases/` and refuses packages for your own use and trial packages; both platforms' packages must come from one commit, and the draft keeps, for each platform, an `app-<platform>.json` with that commit and which components the app can run (`accepts` in the receipt: what it provides, and the oldest version of each it runs with).

Before `--publish` makes the draft public, it renames and labels the files; GitHub's list shows only the labels. The four installers become `Agentic.Complex-…`, so that they come first by name. The `.nupkg` files and `releases.*.json` get a label but keep their names, by which the updater finds them. Afterwards it deletes `app-<platform>.json`, so `--publish` cannot run again for that version; change the notes with `gh release edit`.

Push the build commit to the target repository before publishing the draft. `--publish` checks all platform receipts in the draft and the current upload, including when you supply only a version and release notes. It targets the single build commit even if the default branch has moved. If the commit is unavailable or an existing tag points elsewhere, publishing stops and the tag stays in place.

Components are not in each version's release but in one fixed release with the tag `downloads` (a prerelease, which the script creates when there is none). It is public: what is uploaded can be downloaded at once. So a run uploads the archives of `components/` only with `--downloads`; without it only what `--component` names goes there. The script first checks each archive's size and sha256 against its entry. It uploads the archives, then reads the index again, adds the new entries, and uploads it as the backup `components-index.backup.json` and last as `components-index.json`:

- An archive whose id, version and platform are in the index, and which is there, is not uploaded again; the published one stays. So a component whose content changed always needs a new version.
- A package that is there is never replaced. One that is there but not in the index (a stopped run) is listed when its content is the same; otherwise the script refuses, and the version has to rise.
- The same version with another `requires` is refused, and nothing is uploaded.
- Without the index (a run stopped while replacing it) the script reads the backup and puts the index back. With neither, but with packages there, it refuses; a person gives `--new-list` only when no index was ever published. An edit by hand (such as `revoked`) goes into both files.
- Old versions stay, for the older apps that need them. Do not delete files from `downloads`.
- `--publish` checks each platform's app in the draft: when a component in `OFFERED` (`DOWNLOADS` of `build_components.py` with the motion capture component `service.mocap` and the motion generation component `service.motion`) has no version there that this app can run, it names it and refuses.

Setup installs for the current user and defaults to `%LOCALAPPDATA%\AgenticComplex`. Users can choose a dedicated folder on a local fixed drive. Setup creates a Start menu shortcut and offers an optional desktop shortcut. Rerun the same version to repair it in place. Windows uninstall preserves application data, and files in the program folder that no install put there. Packaging builds `Setup.exe` and `Update.exe` from the pinned Velopack source and gives them to `vpk pack` in place of its own.

- Root: `Agentic Complex.exe` (the renamed `electron.exe` without `resources\default_app.asar`; `flip_fuses.mjs` flips the fuses in the exe itself), Electron's DLLs and resources. It is the only exe a user should start, so `bin\` holds the two the shell starts: `ac-helper.exe` with the two speech DLLs it loads, and `efw.exe` with the `*.spv` files it reads from its own directory. `resources\` holds `app\`, `AppIcon.png` (the icon a portable copy registers for its notifications), `parent_watch.py`, `distribution.json` and `components\<id>\`. Manifests use platform `windows-x64`.
- `runtime.python`: the build host's CPython 3.12 base prefix (without `Scripts`, `Doc`, `include`, `libs`, `Tools`, `Lib\test` and the original `Lib\site-packages`). The prepared locked packages go into `Lib\site-packages`, so `pywin32.pth` takes effect. The entry point is `python.exe` with no shell wrapper; the shell passes `-I -B`. Once the components are staged, packaging runs it with only `SYSTEMROOT` set, also with `voice.gsv`'s site packages, and an import failure or a prefix or `sys.path` outside the directory is an error.
- The `harness.pi` entry point is `node\node.exe`; the agentd component's `fbx_tool` is `tools\fbx-tool.exe`.
