# 给编码智能体的开发手册

[English](agent-guide.en.md) · [文档索引](README.md)

本页给在这个仓库里改代码的编码智能体（以及第一次上手的贡献者）当目录用：每件事一两句话，细节链到对应文档。贡献规则（不收游戏素材、一个 PR 一件事、修 bug 带测试）见 [CONTRIBUTING.md](../CONTRIBUTING.md)。

## 项目

Agentic Complex 是一个跨平台的 3D 桌面角色陪伴应用和模块化个人智能体框架：Electron 外壳带着网页 UI，监督 Python 后台服务 `agentd`、平台 helper 和角色渲染器。功能见[产品指南](product.md)。

## 进程地图

网页 UI（`web/`，React）跑在 Electron 外壳（`app/electron/`）的窗口里，经 preload 的 `window.agenticComplex` 调主进程的 op；外壳启动并监督 `agentd`（`agent/agentd/`，只听 127.0.0.1）、平台 helper（`app/helpers/mac`、`app/helpers/windows`，协议 C12）和角色渲染器（协议 C3）。网页直连 agentd 只能走 `agentd.request`，按 `protocol/ui-bridge/routes.json` 放行。进程间的接口都在 `protocol/` 下，按编号分目录，各带校验器和样例。

- 全貌和顶层目录：[architecture/overview.md](architecture/overview.md)
- 外壳和 helper：[architecture/shell.md](architecture/shell.md)
- agentd：[architecture/agentd.md](architecture/agentd.md)，工具授权：[architecture/tool-gateway.md](architecture/tool-gateway.md)
- 网页：[architecture/web-ui.md](architecture/web-ui.md)
- 角色包与动作、语音：[architecture/characters.md](architecture/characters.md)、[architecture/voice.md](architecture/voice.md)

**渲染器不在本仓库。** macOS 的 Metal 宿主和 Windows 的 `efw.exe` 是私有组件，不在本仓库，只随发行版提供。公开检出里没有渲染器，角色只显示文字；不要为它写代码或测试，渲染相关的问题开 issue。

## 环境

环境搭建（Node、`agent/.venv`、Pi 运行时）见[开发与发行 · 环境](development.md#环境)。以下命令都在仓库根目录运行。

## 构建与测试

### 网页（`web/`）

```sh
npm --prefix web ci --ignore-scripts
npm --prefix web run check            # tsc --noEmit
npm --prefix web test                 # vitest，全部单测
npm --prefix web run check:copy       # 上屏文字规则
npm --prefix web run check:boundary   # 演示边界
npm --prefix web run check:routes     # 路由契约
npm --prefix web run build
cd web && npx vitest run tests/unit/error-notice.test.tsx   # 只跑一个文件
```

不起外壳调网页：`npm --prefix web run dev`，用内置的假桥和演示数据。各项检查的规则见[网页 UI](architecture/web-ui.md)。

### Electron 外壳（`app/electron/`）

```sh
npm --prefix app/electron ci
npm --prefix app/electron run check   # tsc --noEmit
npm --prefix app/electron test        # node --test 'test/**/*.test.ts'
cd app/electron && node --test test/switch.test.ts   # 只跑一个文件
```

`npm ci --ignore-scripts` 装的依赖没有 Electron 运行时，开窗口的测试前先运行 `node app/electron/node_modules/electron/install.js`。`app/electron` 的测试也在 Windows 上跑：依赖 Unix 套接字或 `/bin/sh` 的用例要在 win32 上跳过。

### agentd（`agent/agentd/`）

agentd 测试必须用 `agent/.venv` 的 Python，并设 `AGENTD_DEV_CATALOG` 指向测试用角色库：

```sh
cd agent/agentd/tests
AGENTD_DEV_CATALOG="$PWD/fixtures/characters/current.json" ../../.venv/bin/python -I -m unittest discover -s . -p 'test_*.py'
AGENTD_DEV_CATALOG="$PWD/fixtures/characters/current.json" ../../.venv/bin/python -I -m unittest discover -s . -p 'test_error_record.py'
```

第一条是全量（数千个用例，要几分钟），第二条只跑一个文件。

### 协议与生成器（`protocol/`）

登记表改了以后，生成物由 `protocol/tools/` 的生成器写出，`--check` 只比对：

```sh
python3 -I protocol/tools/gen_all.py --write    # 路由、插件、C12、事件池、错误码，全部重写
python3 -I protocol/tools/gen_all.py --check
python3 -I protocol/tools/gen_errors.py --check # 只查错误码表
agent/.venv/bin/python -I -m unittest discover -s protocol/tools/tests -p 'test_*.py'
cd protocol/C3-host-ipc && python3 -I validate.py   # C3 样例校验
```

### 门禁

`python3 -I tools/qa/gate.py --profile public` 跑公开仓库的全部套件，不需要私有素材或 GPU。改了文档或搬了目录后再跑 `python3 -I tools/qa/check_paths.py --links`。档位和缓存见[开发与发行 · 门禁](development.md#门禁)。

## 开发控制台

```sh
python3 -I tools/dev/dev_console.py
```

它起 vite 热更新（`127.0.0.1:5190`）和真 Electron 外壳，外壳监督 agentd（端口 `48790`）和 helper；开发控制台在 `http://127.0.0.1:48780/`，可以按组件换工作树、看日志和 agentd 的追踪。`--check` 起一次就停，打印一行通过或失败。开发版的设置、数据和日志在 `.local/cache/dev-console/`，不碰已安装 app 的目录。全部参数见[开发与发行 · 开发运行](development.md#开发运行dev-console)。

## 硬规则

- **agentd 导入写绝对路径**：`from infra.store import ...`、`from observation.blacklist import ...`；搬模块时改调用方，不留转发模块。见 [agentd 开发约定](architecture/agentd.md#开发约定)。
- **新 HTTP 路由**：在 `agent/agentd/route_registry.py` 的 `REGISTRY` 里加一条 `Route(...)`，再运行 `python3 -I protocol/tools/gen_routes.py --write`（或 `gen_all.py --write`），它重写 `protocol/ui-bridge/routes.json` 和网页的 `agentd-routes.generated.ts`。不在登记里的路径一律 404。
- **agentd 存储表**：观察类的派生库（`observation/timeline.py`、`observation/attention.py`，经 `infra/store.py` 的 `open_derived` 打开）改了表或存的形状，就给那个模块的 `SCHEMA_VERSION` 加 1；版本不同的文件会被清空重建，没有迁移。用户库 `agentd.sqlite` 的表在 `infra/store.py` 的 `SCHEMA`，版本是 `USER_VERSION`；它写入更高版本后，旧版 agentd 会拒绝打开（`local_data_newer_version`）。
- **插件开关**：每个插件的默认值、依赖、路由和设置行登记在 `protocol/plugins/plugins.json`，改完运行 `python3 -I protocol/tools/gen_plugins.py --write`，外壳、网页和 agentd 都读它的生成物。
- **错误码**：给用户看的失败只传码，原因、下一步和修法动作都写在 `protocol/errors/errors.json`，改完运行 `python3 -I protocol/tools/gen_errors.py --write`。外壳 `ERROR_CODES`（`app/electron/src/common/error-record.ts`）和 agentd `CODES`（`agent/agentd/daemon/error_record.py`）里的每个码都要在表里有一行，`protocol/tools/tests/test_errors.py` 会检查。
- **跨平台**：`app/electron/src/common/` 里不判断平台，平台差异放在 `app/electron/src/main/platform/`；`python3 -I tools/qa/xplat_guard.py "$PWD"` 检查。Windows 的差异见 [Electron 外壳 · Windows 差异](architecture/shell.md#windows-差异)。
- **素材和隐私**：仓库里不放游戏素材、角色包、密钥或个人信息；测试用自己合成的数据。日志和错误记录里不写提示词、对话正文、工具输入或密钥。

## 排障

界面和日志里的错误都有一个码。先在 [troubleshooting.md](troubleshooting.md) 末尾的错误码表里查原因和修法，再按同一页的说明找日志（`error.jsonl`、`agentd-error.jsonl`）和查一轮对话的追踪（`agentd.sqlite` 的 `trace_events`，只读打开）。

## 文档约定

`docs/` 只写当前状态：不写变更历史、本机路径和发版流程。有英文版的文档成对放（`X.md`、`X.en.md`），改一份就改另一份。
