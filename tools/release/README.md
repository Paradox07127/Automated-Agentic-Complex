# 发行

[English](README.en.md)

`build_app.sh` 的产物在 `app/build/releases/<时间-提交>/`。下面的 `release_dir` 是这个目录名：

```sh
bash app/build_app.sh
codesign --verify --strict --deep "app/build/releases/${release_dir}/Agentic Complex.app"
```

- `build_app.sh` 是唯一的 macOS 发行入口，读[发行 profile](#发行配置)，最后一行 JSON 给出 app 的路径，有 DMG 时也给出它的。`sign_bundle.sh` 先签好 app 里的每个二进制，再由 Velopack 的 `vpk pack`（通道 `osx-arm64-stable`，`--channel beta` 时为 `osx-arm64-beta`；不出 .pkg）把 `Agentic Complex.app` 打进 `releases/`：完整 `.nupkg`、`AgenticComplex-osx-arm64-stable-Portable.zip` 和更新 feed。vpk 往 app 里加 `UpdateMac` 和 `sq.version`，所以外层由 vpk 用 Developer ID 签名、公证并装订。输出目录里的 `Agentic Complex.app` 是从这个 Portable.zip 解出来的；首次安装用的 `Agentic Complex.dmg` 也由它做成，DMG 自己再签名、公证、装订。带 `--skip-notarization` 时不做 DMG，也不下载上一版来做增量包。输出目录的 `components/` 里是不随 app 带的组件。此外只有 JSON 构建回执。`tools/release/publish_github.py` 用 `vpk upload github` 把两个平台的 `releases/` 发到同一个 tag `v<版本>` 的 release（stable 通道是正式 release，beta 通道是预发布；app 按设置「关于 › 更新渠道」检查：稳定版只看正式 release，开发版也看预发布，没选过时跟随打包时的通道），再上传 DMG。加 `--downloads` 时还把各 `releases/` 旁边 `components/` 里的组件压缩包传到固定的 `downloads` release，应用从那里下载。动捕和动作生成组件不由发行打包产出，有新版本时用 `--component <条目>` 另加。
- 组件、安装和缺组件时的表现见 [components.md](../../docs/components.md)。
- **Windows**：`tools/release/package_windows.py` 在 Windows 上生成 `Agentic Complex\` 目录并用 `vpk pack` 出安装包与便携 zip，细节见[Windows 便携版](#windows-便携版)。
- 打包要求提交在 `main` 上、发行源码没有未提交的改动（`release.py` 的 `releasable`，Windows 打包也用它）。上传还要求这个提交通过了开发档、Mac 档和 Windows 档：`publish_github.py` 每次上传前用 `release.py` 的 `unpassed` 核对。自己用的包（`--skip-notarization`，或 profile 没有 `notary_keychain_profile`）不能上传。
- 构建仅生成产物。安装时先退出正在运行的 app，再按[安装说明](../../docs/components.md#2-安装和运行)替换。配置和数据保存在 `~/Library/Application Support/`。
- 装完启动 App 后先跑 `python3 -I tools/qa/live_routes.py`（只发 GET，用真实库逐个请求界面能读的接口），汇总行失败数为 0 才算装好。
- 打包工具和 app 包里各部分的来历见[打包内部](#打包内部)。

## 发行配置

- `python3 -I tools/release/release.py --print-profile` 打印实际用的发行配置路径：`AAC_RELEASE_PROFILE` 指定的文件；没有设置时是检出里的 `private/release/release.json`，再没有时是公开的 `app/packaging/release.json`。
- `output_root` 是默认输出目录的上级。`character_catalog` 指一个角色库的 `current.json`，只用于产物冒烟（打开它的默认角色），不打进 app，公开 profile 为 `null`。
- 公开 profile 不带角色库。`ui_art` 是仓库里的 app 图标和标志 `app/packaging/ui-art`：源是 `app/packaging/ui-art-src/` 的 SVG，改完跑 `python3 -I tools/release/render_ui_art.py` 重出 PNG、`AppIcon.icns` 和 `AppIcon.ico`。
- profile 的 `game_ui` 指游戏界面贴图目录，app 把它作为页面的 `game-ui/` 带上；它不进仓库，公开 profile 没有。profile 指的目录不存在时，出的 app 不带这部分贴图。
- profile 的 `props` 指牌桌道具包文件 `cardtable.acchar`，打包时写成可下载组件 `props.cardtable`（入口 `package`，载荷里的 `cardtable.acchar`），Windows 同样。这个文件变了就把 `build_components.py` 的 `PROPS_VERSION` 加一，否则装过的人收不到。它不进仓库，公开 profile 没有。profile 指的文件不存在时，这次发行没有这个组件。
- profile 的 `game_materials` 指游戏角色材质的参数表。mod 的部件用了别的角色的材质时，导入按这张表来画。app 把它放在导入器旁边，macOS 和 Windows 相同。它不进仓库，公开 profile 没有；没有这张表时，这类部件沿用被替换网格的材质，导入结果里会写明。

## 发布说明

`publish_github.py --notes` 的正文既是 GitHub 发布页，也是应用信箱里这个版本的信。

- 发布页直接显示中文和英文。日文整段写在一个注释里，GitHub 不显示，只有日文界面的信会显示。
- 每种语言最多 20 条，一条尽量一句，只写用户能察觉的变化。没有内容的小节删掉。
- 「更新前」只写这一版要用户动手的事。「已知问题」只写这一版新出现的，长期的写进手册对应的页面。
- 下载表和提交对比链接由 `--publish` 加上，不用写。它们不进信里。
- `mail:` 是信的标题。每种语言的那一段从 `lang:` 标记开始，日文那段以单独一行 `-->` 结束。缺任何一个，或某种语言超过 20 条，`--publish` 拒绝发布。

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

## 准备内核运行时

不构建 app，单独准备 `harness.pi` 和 Python 依赖的缓存；最后一行 JSON 的 `directory` 是它的目录：

```sh
agent/.venv/bin/python -I tools/release/harness_runtime.py
```

准备前先编语音文本前端的两个 wheel（要联网和 C 编译器；Windows 上在 MSVC x64 环境里跑），它们写到 `.local/cache/voice-frontend-wheels/<平台>/`：

```sh
agent/.venv/bin/python -I tools/release/build_voice_wheels.py
```

它写到 `.local/cache/personal-agent-runtime/<键>`，发行入口也用这个目录，没有就自己准备。键由各锁文件的内容算出，所以改了任何一个锁就是一个新目录。目录做完整了才改成这个名字，已经在的直接用。`--cache` 换上级目录。

Windows 上用 `--python` 传一个 CPython 3.12 的 `python.exe`；默认是 macOS 的 `agent/.venv/bin/python`。内容见[内核运行时](#内核运行时)。

## 升级 Electron

1. 改 `app/electron/package.json` 里的 `electron` 和它的 lockfile。
2. 在 `app/packaging/electron-runtime.lock.json` 里改 `version`，以及 `archive`、`url` 里的版本。
3. 从新版的 `SHASUMS256.txt` 把 `*electron-v<版本>-darwin-arm64.zip` 一行的哈希抄进 `sha256`，把 `*electron-v<版本>-win32-x64.zip` 一行的哈希连同新的 `archive`、`url` 抄进 `platforms.win32-x64`。两个包各下载一次、自己算 SHA256，两边一致才提交。
4. 核对两处版本一致，再重新构建外壳。

## 出包

前提：

- 构建使用 `main` 上发行源码干净的提交。构建期间保持当前检出提交和发行源码不变。
- PATH 上有 Node.js 24.22.1 或更新版本。先准备配置所需的 UI 美术，缺少必需输入时构建会报错退出。用哪个发行配置见[发行配置](#发行配置)。

```sh
bash app/build_app.sh                    # 出包
bash app/build_app.sh --check            # 只检查前提，不构建
```

- `--output <目录>`：输出目录，不能已存在。默认 `app/build/releases/<时间>-<提交前 8 位>/`。
- `--build-version <版本>`：写进 `CFBundleVersion` 和 host、renderer、web-ui、agentd 的组件版本。默认是构建时刻。
- 每一步做完打印一行它用的秒数。最后一行输出是 JSON，`release_ready` 为 `true`，`app` 是 app 路径。

输出目录：

| 文件 | 内容 |
|---|---|
| `Agentic Complex.app` | app 和它带的组件 |
| `Agentic Complex.dmg` | 首次安装用的磁盘映像；带 `--skip-notarization` 时没有 |
| `releases/` | Velopack 的 `.nupkg`、便携 zip 和更新 feed |
| `components/` | `voice.gsv`（profile 有 `props` 时另有 `props.cardtable`）的压缩包和目录条目 |
| `release-receipt.json` | 发行回执：提交、layout、组件引用、可下载组件的条目（`downloads`）、内核运行时的来源、源码指纹、是否能公开（`publish`）、冒烟结果、每一步的秒数（`seconds`） |
| `source-manifest.json` | 打包的源码文件和源码指纹 |
| `artifact-smoke.json` | 产物冒烟的结果 |

组件里的 Mach-O 在组件构建时签一次，原样拷进 app。app 签名跳过 `Contents/Resources/components/`。

## 打包内部

### 发行工具

发行入口是 `bash app/build_app.sh`，它调 `tools/release/release.py`。`tools/release/` 里的工具：

- `release.py`：主线发行。检查 main、未提交的产品源码、公开包的门禁结论和 UI 美术，构建网页、Electron 外壳和 Swift 二进制（helper、渲染器），再调 `package_app.py`、签名和产物冒烟，写 `source-manifest.json` 和 `release-receipt.json`。
- `package_app.py`：装配 `Agentic Complex.app` 和它的组件。
- `build_components.py`：签名前暂存各组件的载荷，签名后写它们的 `component.json`；`DOWNLOADS` 列的组件写进 `components/`，不进 app。
- `component_manifest.py`：写组件清单。
- `component_index.py`：写组件压缩包、它的条目和 `components-index.json`。
- `harness_runtime.py`：准备内核运行时（Python 依赖、Pi、Node、`rg` 与 `fd`），见下面的[内核运行时](#内核运行时)。
- `source_fingerprint.py`、`gate_receipt.py`：发行由哪些文件构建（`shipping_path`：发行携带的文件加发行工具）、它们的源码指纹，以及 `tools/qa/gate.py` 写的门禁回执。

### 发行 profile 键

`release.py` 构建 `app/electron`（`npm run build`）和 `app/helpers/mac`，从锁定的 `Electron.app` 装配 host。它读发行 profile 的这些键：

| 键 | 默认 | 含义 |
|---|---|---|
| `product_name` | `"Agentic Complex"` | `Resources/app/package.json` 的 `productName`，以及 `CFBundleName`、`CFBundleDisplayName`。app 目录名仍是 `Agentic Complex.app` |
| `app_version` | `"0.3.5"` | `Resources/app/package.json` 的 `version` 和 `CFBundleShortVersionString` |

其余键见[发行配置](#发行配置)。

### Electron 运行时

host 用 Electron 官方的 macOS 或 Windows 发行包装配，不用 `app/electron/node_modules/electron/dist`（`npm ci --ignore-scripts` 不下载它）。`tools/release/electron_runtime.py` 按 `app/packaging/electron-runtime.lock.json` 取当前平台（`darwin-arm64`，Windows 上是 `win32-x64`）的压缩包，核对 SHA256 后解开：

```sh
python3 -I tools/release/electron_runtime.py
```

缓存默认在 `.local/cache/electron-runtime/`。压缩包解到 `electron-v<版本>-<平台>-<包哈希的前 12 位>/`，解完整了才有这个名字，已经在的直接用；里面是 `Electron.app` 和发行包的许可文件。macOS 上用 `/usr/bin/ditto` 解包，它保留框架的符号链接和执行位，Python 的 `zipfile` 会丢掉这些。Windows 的 zip 没有链接，用 `zipfile` 解，根目录是 `electron.exe`、它的 DLL、`resources/`、`locales/` 和许可文件。

锁文件的顶层字段是 `darwin-arm64` 那一项；`platforms.win32-x64` 给出同一版本 Windows 包的 `archive`、`url`、`sha256`，其余字段共用。

| 字段 | 含义 |
|---|---|
| `schema` | `endfield-electron-runtime/v1`，别的值拒收 |
| `version` | Electron 版本，必须等于 `app/electron/package.json` 的 `devDependencies.electron` |
| `platform` | 顶层那一项的平台，`darwin-arm64` |
| `archive` | 包的文件名 `electron-v<版本>-<平台>.zip` |
| `url` | 包的 URL，只接受 `https://github.com/electron/electron/releases/download/` 下的 |
| `sha256` | 包的 SHA256，抄自该版本的 `SHASUMS256.txt` |
| `platforms` | `{"win32-x64": {"archive", "url", "sha256"}}`，规则同顶层字段 |

升级 Electron 的步骤见[升级 Electron](#升级-electron)。

### 外壳装配

`package_app.py` 的 `stage_electron_host` 整份拿 `Electron.app/Contents`：

- 把 `MacOS/Electron` 改名为 `MacOS/AgenticComplex`，删掉 `Resources/default_app.asar` 和 `Resources/electron.icns`。
- 删掉中文、英文、日文以外的 `.lproj`，在留下的里面写入对应语言的权限用途说明 `InfoPlist.strings`。
- Electron 各 helper app 的 bundle id 换成发行 id 开头。
- 加上 `Resources/app/`（`package.json`、`dist/main.mjs`、`dist/preload.cjs`、`dist/native/preview.node`、`tray/`）、`Resources/parent_watch.py` 和 `MacOS/ac-helper`。
- `Info.plist` 保留 Electron 的键，去掉 `ElectronAsarIntegrity`、图标和所有 `*UsageDescription`，再写入发行身份、app 自己的权限用途说明和构建键。

### 熔丝

签名之前，`tools/release/flip_fuses.mjs` 用 `@electron/fuses`（`app/electron` 的开发依赖，所以要先在 `app/electron` 里 `npm ci --ignore-scripts`）关掉 `RunAsNode`、`EnableNodeOptionsEnvironmentVariable` 和 `EnableNodeCliInspectArguments` 三个熔丝，其余熔丝保持 Electron 的默认值：

```sh
node tools/release/flip_fuses.mjs "<输出目录>/Agentic Complex.app"
```

macOS 上熔丝在 `Contents/Frameworks/Electron Framework.framework/Electron Framework` 里。脚本把读回的熔丝打印成一个 JSON 对象（`file`、`version`，以及 `fuses`：每个熔丝名对应 `enabled`、`disabled` 或 `removed`）；框架里没有熔丝时失败。它不重签，`sign_bundle.sh` 随后签整个 app。`app/electron/node_modules` 里的开发用 Electron 不翻熔丝。

### 签名权限

`tools/platform/sign_bundle.sh` 只在签名身份是 Developer ID Application 证书（开 hardened runtime）时，用 `--entitlements` 传 `app/packaging/entitlements/` 里的文件。它按 app 的 `Contents/` 下（或组件载荷下）的路径匹配，app 本身用 `main.plist`。Apple 规定只给可执行文件加权限，共享库、框架和进程内插件继承宿主可执行文件的权限（[Hardened Runtime](https://developer.apple.com/documentation/security/hardened-runtime)）。没有文件给 `com.apple.security.get-task-allow`，公证会拒收它（[Resolving common notarization issues](https://developer.apple.com/documentation/security/resolving-common-notarization-issues)）。

| 文件 | 签的路径 | 来历 |
|---|---|---|
| `main.plist` | app（`Contents/MacOS/AgenticComplex`） | osx-sign 的 `default.darwin.plist` 去掉摄像头、蓝牙、打印、USB、定位和照片，加上 Apple Events |
| `helper.plist` | `Frameworks/* Helper.app` | `main.plist` 去掉录音和 Apple Events：页面不录音，只有主进程起 `osascript` |
| `helper-gpu.plist` | `Frameworks/* Helper (GPU).app` | osx-sign 的 `default.darwin.gpu.plist` |
| `helper-renderer.plist` | `Frameworks/* Helper (Renderer).app` | osx-sign 的 `default.darwin.renderer.plist` |
| `helper-plugin.plist` | `Frameworks/* Helper (Plugin).app` | osx-sign 的 `default.darwin.plugin.plist` |
| `node.plist` | `harness.pi` 载荷里的 `node/bin/node` | Node 的 `tools/osx-entitlements.plist` 去掉 `get-task-allow` |
| `python.plist` | `runtime.python` 载荷里的 `bin/python3.<次版本>` | 空 |
| `ac-helper.plist` | `MacOS/ac-helper` | 平台 helper 自己录音、发 Apple Events，它和 app 都带这两个键 |
| `renderer.plist` | `MacOS/AgenticComplexMetalAvatar` | 空 |

osx-sign 的文件取自提交 `ca7726ffb7da556a20ba95ab9c013049afdda6fb`（[entitlements](https://github.com/electron/osx-sign/tree/ca7726ffb7da556a20ba95ab9c013049afdda6fb/entitlements)），它的 `src/sign.ts` 按路径选：`(Plugin).app`、`(GPU).app`、`(Renderer).app`，其余（app 和普通的 `Helper.app`）用 `default.darwin.plist`。Node 的文件取自标签 `v24.24.0`（`app/packaging/node-runtime.lock.json` 锁定的版本，[osx-entitlements.plist](https://github.com/nodejs/node/blob/v24.24.0/tools/osx-entitlements.plist)），Node 自己的 `tools/osx-codesign.sh` 用它加 `--options runtime` 和 `--timestamp` 签 `bin/node`。

| 键 | 文件 | 含义 |
|---|---|---|
| [`com.apple.security.cs.allow-jit`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.allow-jit) | main、helper、helper-gpu、helper-renderer、helper-plugin、node | 可以用 `MAP_JIT` 建可写可执行内存 |
| [`com.apple.security.device.audio-input`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.device.audio-input) | main、ac-helper | 可以用麦克风录音 |
| [`com.apple.security.automation.apple-events`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.automation.apple-events) | main、ac-helper | 可以请求用户允许向别的 app 发 Apple Events |
| [`com.apple.security.cs.allow-unsigned-executable-memory`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.allow-unsigned-executable-memory) | helper-plugin、node | 可以不受 `MAP_JIT` 限制地建可写可执行内存 |
| [`com.apple.security.cs.disable-library-validation`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.disable-library-validation) | helper-plugin、node | 可以加载未签名的插件或框架 |
| [`com.apple.security.cs.disable-executable-page-protection`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.disable-executable-page-protection) | node | 关掉启动和运行期间的全部代码签名保护 |
| [`com.apple.security.cs.allow-dyld-environment-variables`](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.security.cs.allow-dyld-environment-variables) | node | 受动态链接器环境变量影响 |

### 内核运行时

发行只带一个内核：Pi，在 `harness.pi` 组件里。不打包 Claude Agent SDK、Codex 包或 Claude、Codex 的 CLI；Claude 和 Codex 用用户机器上装好的 CLI。也不打包任何用户凭据。

- Python 依赖按 `agent/agentd/requirements-character-agent.lock` 和 `app/packaging/requirements-content.lock`（给 VMD 导入用的 numpy）安装，必须带 wheel 哈希。每个平台 wheel 另带第二个 `--hash`（`win_amd64` 的 cp312 wheel）；`pywin32`（只在 Windows 上用）带 `; sys_platform == "win32"`，macOS 上跳过。
- 准备时总是装 Pi 锁定的 npm 依赖树（不跑生命周期脚本），用 esbuild 打包，再加上官方的独立 Node 二进制。Node 的版本和 SHA256 锁在 `app/packaging/node-runtime.lock.json`：顶层字段是 `darwin-arm64` 的 tarball，`platforms.win32-x64` 给出官方 `node-v<版本>-win-x64.zip` 的 `archive`、`url`、`sha256`。macOS 上检查版本和 Mach-O 依赖库，拒收 Homebrew 的启动器；Windows 上只查版本。
- Pi 的 grep 和 find 工具运行的 `rg`（ripgrep）和 `fd` 取自它们 GitHub 发布页的压缩包，两个平台的地址和 SHA256 锁在 `app/packaging/search-tools.lock.json`；每个包只取出程序和许可文件。agentd 把程序所在的目录加在 Pi 的 PATH 最后，用户自己装的 `rg` 和 `fd` 优先。
- `npm ci` 之后用 esbuild 把 `pi_runner.mjs` 用到的部分打进 `@earendil-works/pi-coding-agent/dist`（压缩空白和语法，不改名字），删掉其余的 `node_modules`，`@aws-sdk`、`@smithy`、`@google` 这些服务商 SDK 不打进去；Pi 的包目录里另外只留 `package.json` 和 `docs/codemode.md`（codemode 工具的说明叫模型去读它）。
- 准备工具用一个临时的安装用 venv，不往开发用的解释器里装 pip 或包。准备好的目录记录源锁的哈希，里面有指向目录外的链接时准备失败。打包时只复制锁定的 wheel 安装生成的站点包，跳过 `build_components.py` 的 `SITE_UNUSED` 列出的部分。升级后列出的路径不在了，构建报 `site_unused_path_missing`。`runtime.python` 把启动用的纯 Python 依赖的源码与字节码放进 `site-packages/startup.zip`，由同目录的 `startup.pth` 加入搜索路径。`certifi` 和证书文件留在常规目录里。
- 语音文本前端（gsv.cpp 文本 sidecar 的分词和 G2P 包）按 `app/packaging/requirements-voice-frontend.lock` 装进准备好的运行时的 `voice-site`，打包到 `voice.gsv/payload/text-frontend/site/`，由文本 sidecar 自己加进路径；两边都要的包只在 `runtime.python` 里带一份。安装时不解析依赖（`--no-deps`）：`g2p-en` 声明了 GPL 的 `distance`，但从不导入它。不含韩语的包。`jieba` 和 `pyopenjtalk` 在 PyPI 上只有 sdist，由 `tools/release/build_voice_wheels.py` 编成 wheel，写到 `.local/cache/voice-frontend-wheels/<平台>/`（`darwin-arm64` 或 `win32-x64`）；`app/packaging/voice-frontend-wheels.lock.json` 锁它们的版本，以及 sdist 的地址和 sha256；准备时缺这个版本的 wheel 报 `voice_wheel_missing`。文本 sidecar 本身由 voice.gsv 组件带上（`text-frontend/tools/text_sidecar.py`）。
- 依赖原有的许可声明留在各自的包里。`release-receipt.json` 记录运行时的来源、全部组件引用和 layout。
- 载荷路径：Node 是 `harness.pi/payload/node/bin/node`，Pi 是 `harness.pi/payload/pi-runtime`，`rg` 和 `fd` 在它的 `bin/` 里，Node、`rg` 和 `fd` 的许可在 `harness.pi/payload/licenses/`。Windows 上准备好的运行时保留 zip 的布局（`node/node.exe` 和 `node/node_modules/npm`），安装用 venv 的解释器是 `Scripts\python.exe`。
- 发行入口的 `--check` 只读：报告 layout 和当前依赖缓存是否已准备好。正常构建在需要时准备缓存。单独准备的命令见[准备内核运行时](#准备内核运行时)。

### Windows 便携版

Windows 由 `tools/release/package_windows.py` 把构建产物装成目录 `Agentic Complex\`，再用 Velopack（`vpk pack`）产出 `Setup.exe`、`.nupkg`、便携 zip 和更新 feed，不签名。`--commit` 是构建所用的提交，`--publish` 标明这个包可以公开，`--trial` 标明是不在 `main` 上的试用包；三项都写进 `<output>/release-receipt.json`。

`tools/release/publish_github.py` 把两个平台的包传到同一个 GitHub 草稿。它读 `releases/` 旁边的 `release-receipt.json`，拒绝自己用的包和试用包；两个平台的包必须来自同一个提交，草稿里每个平台一份 `app-<平台>.json`，记着这个提交和这个 app 能用哪些组件（取自 receipt 的 `accepts`：它提供什么、各组件最低要哪个版本）。

`--publish` 公开前给草稿里的文件改名、加说明，GitHub 的列表只显示说明。四个安装文件改成 `Agentic.Complex-…`，这样按名字排在最前面；`.nupkg` 和 `releases.*.json` 只加说明，不改名，因为更新器按名字找它们。公开后删掉 `app-<平台>.json`，所以同一个版本不能再跑一次 `--publish`；要改正文用 `gh release edit`。

公开草稿前，先把构建所用的提交推到目标仓库。`--publish` 会核对本次上传和草稿里的全部平台回执，用唯一的构建提交创建版本标签。即使只传版本号和发布说明也会检查。查不到构建提交，或现有同名标签指向其他提交时，发布会停止，原标签保持不变。

组件不放在每个版本的 release 里，而是放在 tag 为 `downloads` 的固定 release（预发布，没有时由脚本建）。它是公开的，传上去马上就能下载，所以只有加了 `--downloads` 才会传 `components/` 里的压缩包；不加时只传 `--component` 点名的。脚本先核对每个压缩包的大小和 sha256 与它的条目一致，再传压缩包，最后重读一次目录、并进新条目，先传备份 `components-index.backup.json`，再传 `components-index.json`：

- 同一 id、版本和平台已经在目录里、压缩包也在时不再传，保留已发布的那一份。所以组件内容变了一定要加版本。
- 已经传上去的包从不覆盖。包在而目录里没有（上次中断）时，内容相同就补进目录，不同就拒绝，要加版本。
- 版本没变而 `requires` 变了时拒绝，什么都不传。
- 正式目录不在（上次替换时中断）时读备份，并把它补上。两份都不在而已经有包时拒绝；只有从没发布过目录时，才由人加 `--new-list`。手工改目录（比如写 `revoked`）时，两份都要改。
- 旧版本留着，旧 app 还要用。不要删 `downloads` 里的文件。
- `--publish` 会核对草稿里每个平台的 app：`OFFERED`（`build_components.py` 的 `DOWNLOADS` 加动捕组件 `service.mocap` 和动作生成组件 `service.motion`）里有哪个组件在这个平台上没有它能用的版本，就写出名字并拒绝发布。

安装版仅为当前用户安装，默认位置为 `%LOCALAPPDATA%\AgenticComplex`。安装时可选择本机固定磁盘上的专用目录。开始菜单默认有入口，桌面快捷方式由用户选择。重跑同版本安装包可在原目录修复。系统卸载保留应用数据，也保留程序目录里不是安装放进去的文件。打包时从锁定的 Velopack 源码编译 `Setup.exe` 和 `Update.exe`，换掉 `vpk` 自带的，再由 `vpk pack` 打包。

- 根目录：`Agentic Complex.exe`（改名的 `electron.exe`，删掉 `resources\default_app.asar`，`flip_fuses.mjs` 直接翻 exe 里的熔丝）、Electron 的 DLL 和资源。用户只该启动这一个 exe，所以 `bin\` 里放外壳自己启动的 `ac-helper.exe`（和它加载的两个语音 DLL）、`efw.exe`（和它从自己目录读的 `*.spv`）。`resources\` 下是 `app\`、`AppIcon.png`（免安装版登记通知用的图标）、`parent_watch.py`、`distribution.json` 和 `components\<id>\`。清单的平台是 `windows-x64`。
- `runtime.python`：构建机上 CPython 3.12 的基础前缀（不含 `Scripts`、`Doc`、`include`、`libs`、`Tools`、`Lib\test` 和原来的 `Lib\site-packages`）。准备好的锁定站点包放进 `Lib\site-packages`，`pywin32.pth` 因此生效。入口是 `python.exe`，没有 shell 包装，`-I -B` 由外壳传。组件暂存好后只带 `SYSTEMROOT` 运行它，连同 `voice.gsv` 的站点包，导入失败或前缀、`sys.path` 落在目录外都报错。
- `harness.pi` 的入口是 `node\node.exe`；agentd 组件的 `fbx_tool` 是 `tools\fbx-tool.exe`。
