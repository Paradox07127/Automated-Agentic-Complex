---
id: coding-sessions
group: sense
title: 智能体会话
order: 5
plugin: coding_sessions
target: {"page":"features","item":"plugins.coding_sessions"}
related: dispatch-tasks, other-kernels
---

**做什么**：让角色读取本机 Claude Code 与 Codex 的会话记录，跟进你交给它们的任务进度。开关在[功能 › 智能体会话](app:features/plugins.coding_sessions)，默认关着；这一个开关同时管读取会话记录和在桌面批准 Claude Code 的权限请求。

**怎么用**：打开后，进度会出现在[每日简报](app:overview)页的「进行中」（这一页要同时打开[功能 › 每日简报](app:features/plugins.daily_brief)），[记忆 › 项目](app:memory/projects)也要它开着才会整理。打开后开关下方会出现[Claude Code 桌面审批](app:features/hooks)；在终端运行一次安装命令后，Claude Code 要权限时可以直接在桌面上批准；Codex 仍在它自己的界面里批准。

**开了会怎样**：会话详情只在本机保留 48 小时。关掉它时会先请你确认删除；确认后重启后台服务时，已经存下的会话内容和由它整理出的工作记录会被清除。改了开关，后台服务会自己重启，等几秒生效。
