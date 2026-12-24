# 参与贡献 / Contributing

本项目是实验性质的非官方同人项目，仍在早期开发。欢迎提 issue 和 PR。

This is an experimental, unofficial fan project in early development. Issues and pull requests are welcome.

## 不接收的内容 / What this repository does not accept

- 游戏素材：模型、贴图、动作、音频、字体、界面图、文本，以及由它们转换或截取出来的文件。
- 游戏资源的提取、解包、解密工具，以及密钥、资源路径表和对象转储。
- 游戏角色的角色包、人设和声线。
- 密钥、token、证书和个人信息。

带这些内容的 issue 和 PR 会被关闭，内容会被删除。仓库里没有示例角色，示例和测试请用自己合成的数据。

- Game assets: models, textures, animations, audio, fonts, interface images and text, and files converted or captured from them.
- Tools that extract, unpack or decrypt game resources, and keys, resource path tables and object dumps.
- Character packages, personas and voices of game characters.
- Keys, tokens, certificates and personal information.

Issues and pull requests that contain these are closed and the content is removed. The repository has no sample character; for examples and tests, use data you made yourself.

## 渲染器 / The renderer

角色渲染器（macOS Metal 宿主和 Windows `efw.exe`）不在本仓库，只随发行版提供；从本仓库构建时角色只显示文字。渲染相关的问题请开 issue，附截图、日志和复现步骤。

The character renderer (the macOS Metal host and the Windows `efw.exe`) is not in this repository and ships only in releases; a build from this repository shows characters as text only. For rendering problems, open an issue with screenshots, logs and the steps to reproduce.

## 提交之前 / Before you open a pull request

环境准备见[开发与发行](docs/development.md)。然后在仓库根目录运行：

Set up the environment as [Development and release](docs/development.en.md) describes, then run from the repository root:

```sh
python3 -I tools/qa/gate.py --profile public

# 改了 agent/ 时再跑 agentd 单测 / also run the agentd unit tests when you change agent/
cd agent/agentd/tests
AGENTD_DEV_CATALOG="$PWD/fixtures/characters/current.json" ../../.venv/bin/python -I -m unittest discover -s . -p 'test_*.py'
```

- 一个 PR 只做一件事，写明改了什么、怎么验证的。
- 写明用户影响和验证方法。改功能时，先复用已有场景，同时替换或删除过时期望。仅为现有测试发现不了的独立故障补用例，选能暴露问题且开销最小的一层。跨进程或设备才能暴露的故障才需要相应的端到端测试。
- 代码、标识符和提交信息用英文。
- 会改变界面或行为的改动，请先开 issue 讨论。

- One change per pull request. Say what it changes and how you checked it.
- Explain the user impact and how to verify it. Reuse an existing scenario and replace or remove obsolete expectations when behavior changes. Add a case only for a distinct failure that existing tests would miss. Choose the least expensive layer that exposes it. Reserve end-to-end tests for risks that require process or device interaction.
- Code, identifiers and commit messages are in English.
- Open an issue first for a change to the interface or to behaviour.

## 提交 / Commits

- 一个提交只做一件事，能单独撤回。一个功能合入时是一个提交；补漏的改动先并回原提交。
- 标题写成 `类型(模块): 做了什么`，不超过 72 个字符，例如 `fix(agentd): keep the picked service when its key is gone`。
- 类型只用 `feat`（新功能）、`fix`（修错）、`refactor`（行为不变的改写）、`perf`（性能）、`test`、`docs`、`build`（构建、打包、依赖和仓库工具）。
- 模块用小写英文写改动所在的部分，例如 `agentd`、`web`、`electron`、`helper-mac`、`helper-win`、`renderer`、`protocol`、`voice`、`motion`、`mocap`、`qa`、`release`。
- 标题下空一行，用 1–3 行写原因和对用户的影响。
- `main` 的历史是一条直线，不带合并提交。

- A commit does one thing and can be reverted alone. A feature lands as one commit; fold later corrections into the commit they correct.
- A title is `type(module): what it does`, at most 72 characters, for example `fix(agentd): keep the picked service when its key is gone`.
- The types are `feat` (a new feature), `fix`, `refactor` (same behaviour), `perf`, `test`, `docs` and `build` (build, packaging, dependencies and repository tools).
- The module names the part that changes, in lower case, for example `agentd`, `web`, `electron`, `helper-mac`, `helper-win`, `renderer`, `protocol`, `voice`, `motion`, `mocap`, `qa` or `release`.
- After an empty line, 1–3 lines give the reason and the effect on the user.
- The history of `main` is one line without merge commits.

你提交的内容按本仓库的 [AGPL-3.0 许可证](LICENSE)发布。

Your contribution is released under this repository's [AGPL-3.0 License](LICENSE).
