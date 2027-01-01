# 给编码智能体的开发手册

[English](agent-guide.en.md) · [文档索引](README.md)

本页按功能列出代码入口和验证方法。贡献规则见 [CONTRIBUTING.md](../CONTRIBUTING.md)。

## 项目

Agentic Complex 是一个跨平台的 3D 桌面角色陪伴应用和模块化个人智能体框架：Electron 外壳带着网页 UI，监督 Python 后台服务 `agentd`、平台 helper 和角色渲染器。功能见[产品指南](product.md)。

## 进程地图

网页 UI（`web/`，React）跑在 Electron 外壳（`app/electron/`）的窗口里，经 preload 的 `window.agenticComplex` 调主进程的 op；外壳启动并监督 `agentd`（`agent/agentd/`，只听 127.0.0.1）、平台 helper（`app/helpers/mac`、`app/helpers/windows`，协议 C12）和角色渲染器（协议 C3）。网页直连 agentd 只能走 `agentd.request`，按 `protocol/ui-bridge/routes.json` 放行。进程间的接口定义在 `protocol/` 下：带编号的目录是各接口的定义、样例或校验器，网页桥的 op 和路由在 `protocol/ui-bridge/`。

- 全貌和顶层目录：[architecture/overview.md](architecture/overview.md)
- 外壳和 helper：[architecture/shell.md](architecture/shell.md)
- agentd：[architecture/agentd.md](architecture/agentd.md)，工具授权：[architecture/tool-gateway.md](architecture/tool-gateway.md)
- 网页：[architecture/web-ui.md](architecture/web-ui.md)
- 角色包与动作、语音：[architecture/characters.md](architecture/characters.md)、[architecture/voice.md](architecture/voice.md)

**渲染器不在本仓库。** macOS 的 Metal 宿主和 Windows 的 `efw.exe` 是私有组件，不在本仓库，只随发行版提供。公开检出里没有渲染器，角色只显示文字；不要为它写代码或测试，渲染相关的问题开 issue。

## 环境

环境搭建（Node、`agent/.venv`、Pi 运行时）见[开发 · 环境](development.md#环境)。以下命令都在仓库根目录运行。

## 构建与测试

环境、构建和整套检查见[开发](development.md)。装好依赖后，可在仓库根目录按需验证一个文件。

```sh
(cd web && npx vitest run tests/unit/error-notice.test.tsx)
(cd app/electron && node --test test/switch.test.ts)
(cd agent/agentd/tests && AGENTD_DEV_CATALOG="$PWD/fixtures/characters/current.json" ../../.venv/bin/python -I -m unittest discover -s . -p 'test_error_record.py')
```

### 协议与生成器

登记表变更后用 `--write` 重新生成文件，`--check` 只比对结果。

```sh
python3 -I protocol/tools/gen_all.py --write    # 插件、设置、路由、C12、事件池、错误码、语音原因码、消息定义，全部重写
python3 -I protocol/tools/gen_all.py --check
python3 -I protocol/tools/gen_errors.py --check # 只查错误码表
agent/.venv/bin/python -I -m unittest discover -s protocol/tools/tests -p 'test_*.py'
cd protocol/C3-host-ipc && python3 -I validate.py   # C3 样例校验
```

### 门禁

公开 CI、按改动选测与缓存见[开发 · 门禁](development.md#门禁)。

## 开发控制台

```sh
python3 -I tools/dev/dev_console.py
```

它起 vite 热更新（`127.0.0.1:5190`）和真 Electron 外壳，外壳监督 agentd（端口 `48790`）和 helper；开发控制台在 `http://127.0.0.1:48780/`，可以按组件换工作树、看日志和 agentd 的追踪。`--check` 起一次就停，打印一行通过或失败。开发版的设置、数据和日志在 `.local/cache/dev-console/`，不碰已安装 app 的目录。全部参数见[开发 · 开发运行](development.md#开发运行dev-console)。

## 硬规则

- **agentd 导入写绝对路径**：`from infra.store import ...`、`from observation.blacklist import ...`；搬模块时改调用方，不留转发模块。见 [agentd 开发约定](architecture/agentd.md#开发约定)。
- **新 HTTP 路由**：在 `agent/agentd/route_registry.py` 的 `REGISTRY` 里加一条 `Route(...)`，`plugins` 写明哪些插件开着时它才应答，没有就写 `()`，再运行 `python3 -I protocol/tools/gen_routes.py --write`（或 `gen_all.py --write`），它重写 `protocol/ui-bridge/routes.json` 和网页的 `agentd-routes.generated.ts`。不在登记里的路径一律 404。
- **agentd 存储表**：agentd 自己记下的库（`observation/timeline.py`、`observation/attention.py`，和放追踪事件、屏幕记录的 `activity.sqlite`，经 `infra/store.py` 的 `open_derived` 打开）改了表或存的形状，就把 `SCHEMA_VERSION`（`activity.sqlite` 是 `infra/store.py` 的 `ACTIVITY_VERSION`）加 1；版本不同的文件会被清空重建，没有迁移。`activity.sqlite` 只多一张新表时不加：打开时会补建，加了反而清空用户的编程记录。损坏的文件也会清空重来：上次没有正常退出时在打开时检查，否则等 agentd 就绪后检查，下次启动时清空。用户库 `agentd.sqlite` 的表在 `infra/store.py` 的 `SCHEMA`，版本是 `USER_VERSION`；用户不能丢的东西放这里，改表要在 `MIGRATIONS` 加一步；它写入更高版本后，旧版 agentd 会拒绝打开（`local_data_newer_version`）。
- **插件开关**：每个插件的默认值和设置行登记在 `protocol/plugins/plugins.json`，改完运行 `python3 -I protocol/tools/gen_plugins.py --write`，外壳、网页和 agentd 都读它的生成物。
- 用户可见的失败原因和处理动作写入 `protocol/errors/errors.json`，三种语言的文字写入 `protocol/i18n/<语言>/errors.json`，运行 `python3 -I protocol/tools/gen_errors.py --write`，在相应界面验证原因可读、操作有效。
- **跨平台**：`app/electron/src/common/` 里不判断平台，平台差异放在 `app/electron/src/main/platform/`；`python3 -I tools/qa/layer_guard.py "$PWD"` 检查。Windows 的差异见 [Electron 外壳 · Windows 差异](architecture/shell.md#windows-差异)。
- **素材和隐私**：仓库里不放游戏素材、角色包、密钥或个人信息；测试用自己合成的数据。日志和错误记录里不写提示词、对话正文、工具输入或密钥。

## 排障

界面和日志里的错误都有一个码。先在 [troubleshooting.md](troubleshooting.md) 末尾的错误码表里查原因和修法，再按同一页的说明找日志（`error.jsonl`、`agentd-error.jsonl`）和查一轮对话的追踪（`activity.sqlite` 的 `trace_events`，只读打开）。

## 文档约定

`docs/` 只写当前状态：不写变更历史、本机路径和发版流程。有英文版的文档成对放（`X.md`、`X.en.md`），改一份就改另一份。
