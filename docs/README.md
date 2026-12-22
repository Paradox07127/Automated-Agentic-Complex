# 文档索引

[English](README.en.md) · [项目 README](../README.md)

本目录仅包含可公开的现行文档，按「使用应用」「架构与接口」「源码开发」三类组织。

## 使用应用

- [用户手册](manual/README.md)：按想做的事分组，每项功能做什么、在哪、怎么开、开了会怎样，以及常见问题的头几步。
- [功能一览](features.md)：15 项功能各做什么、需要什么、默认开不开。
- [产品指南](product.md)：控制面板页面、15 项模块化插件、桌面互动、对话与 AI 引擎、记忆、语音、感知隐私与排障。
- [组件与安装](components.md)：组件构成、安装与升级、缺失组件降级行为和可下载组件。
- [导入外部动作](guides/motion-import.md)：VMD、BVH、glTF、GLB、VRMA、FBX 导入与重定向限制、MMD 整包工程导入与桌面窗沿互动。
- [部署语音服务](guides/tts-deploy.md)：自部署 GPT-SoVITS 口型同步语音服务、声线包上传以及直连/SSH/本机连接方式。
- [浏览器扩展](guides/browser-extension.md)：Chrome MV3 扩展的标签页状态、可选网页正文、隐私规则与安装步骤。
- [排障](troubleshooting.md)：日志与错误记录的位置和格式、查一轮对话的追踪、复制诊断信息、按组件的排障步骤与全部错误码。

## 架构与接口

- [仓库与运行架构](architecture/overview.md)：公开目录分工、运行时进程拓扑、外置服务接法与发行产物结构。
- [Electron 外壳与平台 Helper](architecture/shell.md)：主进程、透明桌面浮层、`ac-helper`、隐私与电脑控制规则、快捷键与 Windows 差异（3D 渲染器为闭源组件，源码不在公开仓库）。
- [agentd 后台服务](architecture/agentd.md)：Python 分层架构、角色主会话、可替换内核、本机 `gsv.cpp` 引擎、可下载组件与观察简报。
- [网页 UI](architecture/web-ui.md)：React 前端结构、界面视觉规则、URL 演示状态、假桥与自动化校验。
- [工具网关与授权路径](architecture/tool-gateway.md)：工具授权方法、电脑操作的执行规则、租约时长与撤销机制。
- [角色包、动作生成与视频动捕](architecture/characters.md)：角色包构建工具、原生包格式、文本动作生成服务与视频动捕服务说明。
- [外接动作生成接口](architecture/motion-provider.md)：SOMA-30 HTTP 动作生成服务契约、约束格式与角色动作校准。
- [语音合成服务](architecture/voice.md)：GPT-SoVITS 外部语音服务的接口、声线包结构、口型对齐与取消机制，以及本机默认的 Breeze 引擎。

## 源码开发

- [给编码智能体的开发手册](agent-guide.md)：给编码智能体和新贡献者的目录：进程地图、各组件的构建与测试命令、开发控制台、硬规则和排障入口。
- [开发](development.md)：从公开源码搭建环境、本机开发控制台（Dev Console）、单组件构建与测试、Windows 开发、macOS 开发热部署（`dev_deploy.py`）和公开门禁校验。
- [内核运行时打包](../tools/release/README.md#内核运行时)：随应用打包的 Pi 运行时与依赖锁说明（Codex、Claude Code 与 ACP 使用本机安装的版本）。
