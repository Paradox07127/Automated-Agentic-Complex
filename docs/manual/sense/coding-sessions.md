---
id: coding-sessions
group: sense
title: 智能体会话
order: 5
plugin: coding_sessions
target: {"page":"features","item":"plugins.coding_sessions"}
related: review, daily-brief, dispatch-tasks, other-kernels
---

你在终端里用 Claude Code 或 Codex 干活时，她替你盯着：出错了、在等你批准，她身边会有标记。还可以直接在桌面上批准 Claude Code 的请求。默认关着。

没用过这两个工具，就不需要这个功能。

## 打开它

1. 在[功能 › 智能体会话](app:features/plugins.coding_sessions)点「开启」，等几秒。
2. 照常在终端里启动 Claude Code 或 Codex，给它一件事做。

不用改这两个工具的设置。她读的是它们存在你电脑上的会话记录，只读打开功能以后新写的部分。

## 在哪里看

| 在哪 | 能看到什么 |
| --- | --- |
| 她身边的标记 | 有会话在等你批准，或出错了 |
| [任务](app:tasks)页「进行中」 | 等你批准的 Claude Code 请求 |
| [每日简报](app:overview) | 当天出错或在等你的会话 |
| [记忆 › 项目](app:memory/projects) | 把一次次会话整理成项目，见[回顾和项目](review.md) |
| [任务 › 定时](app:tasks/sched) | 新建定时任务时，可以选「智能体会话结束后」开始 |

后三处要另外打开对应的功能。

你让她派给 Claude Code 或 Codex 的任务，也在任务页里，见[派发任务](../tasks/dispatch-tasks.md)。

## 在桌面上批准 Claude Code

Claude Code 运行命令或改文件前会问你。装好「Claude Code 桌面审批」以后，这个问题会变成桌面上的一张卡片，不用切回终端。Codex 不支持，仍在它自己的界面里批准。

### 安装

1. 打开[Claude Code 桌面审批](app:features/hooks)。
2. 在「预览将修改的项」旁点「在终端运行」，看看会改什么。这一步不写任何东西。
3. 在「确认并执行安装」旁点「在终端运行」，看清弹出的命令，点「确定」。它会直接在终端里运行，Mac 和 Windows 都一样，不用你粘贴。
4. 回来点「重新检测」。显示「已安装」就好了。

> [!NOTE]
> 安装会改你的 Claude Code 个人设置文件 `~/.claude/settings.json`：加上一条「要权限时先问 Agentic Complex」的规则。其他内容不动，对你所有的项目生效。

### 批准或拒绝

卡片上写着要运行什么、还剩多少秒。

| 操作 | 效果 |
| --- | --- |
| 批准 | 只允许这一次 |
| 拒绝 | 不允许。在任务页可以在「详情」里写一句理由 |
| 本会话都允许同类操作 | 在任务页勾上再批准，这个会话里同类的事不再问 |
| 收起 | 先放一边，之后到[任务](app:tasks)页处理 |

删除文件夹、强制推送这类危险操作会标红，写明危险在哪。点「批准」后，还要再点一次「确认批准」；用键盘按也一样。

大约 55 秒没有处理，请求就回到终端，由你在那里回答，[消息](app:inbox)里会留一行。你先在终端里回答了，卡片会自己收走。应用没开着时，Claude Code 和平时一样在终端里问你。

### 撤销安装

在[Claude Code 桌面审批](app:features/hooks)点「卸载」，再确认一次。只删掉加上的那一条，会话记录还在。

## 关掉它

在[功能 › 智能体会话](app:features/plugins.coding_sessions)点「关闭」。

> [!WARNING]
> 关掉时会先问你，点「关闭并删除」才关。她记下的会话内容和由它整理出的项目会删掉，[回顾](review.md)里的全部片段、用到它们的日报和周报也会一起删，不能恢复。装过的桌面审批会自动卸载，还没批的请求按拒绝答复。Claude Code 和 Codex 自己的记录不受影响。

## 隐私

- 读到的内容存在你的电脑上。你发的话、工具的输入输出和回复的全文留 24 小时。活动记录留 48 小时，里面有你发的每句话的前 500 字，和每条回复的前 200 字、每次工具调用的命令或文件路径的前 200 字。会话标题、项目文件夹和用到的工具名留 30 天。由它整理出的项目一直留着，直到你删。
- 它本身不花模型用量。但你和她聊天、写日报、整理项目时，会话内容会发给你选的模型。
- 你对编程工具说的话算会话内容，只由这个开关管。[允许读取当前输入文本](app:features/typing)只管你在输入框里打的字，关掉它不影响会话记录、项目和日报。
- 在[排除名单](../privacy/filters.md)里按窗口标题排除，标题对得上的会话就不会记录。
- 免打扰时，她也不读会话。

## 常见问题

**会话开着，任务页里却没有**：你自己在终端里开的会话不会列在任务页，只有等你批准的请求会出现在那里。

**装好了审批，卡片没出来**：先点「重新检测」，看是不是「已安装」。再重新启动正在运行的 Claude Code。Claude Code 本来就允许的操作不会问你。

**写着「无法检查」**：Claude Code 的设置文件读不出来。先确认 Claude Code 能正常启动，再点「重新检测」。

**点「前往终端 ↗」，前面的不是那个会话**：在 Mac 上，它只把会话所在的程序叫到最前面。窗口和标签页要你自己切换。

<!-- web -->

## 她读哪些文件

| 工具 | 默认位置 | 改过位置时 |
| --- | --- | --- |
| Claude Code | `~/.claude/projects` | 按环境变量 `CLAUDE_CONFIG_DIR` 找 |
| Codex | `~/.codex/sessions` | 按环境变量 `CODEX_HOME` 找 |

她只读，不改这些文件。

## 安装改了什么

安装在 Claude Code 个人设置的 `hooks` 里加一条 `PermissionRequest`。每次要权限时，Claude Code 最多等它 65 秒；它没有回应，Claude Code 就照常在终端里问你。

想自己动手撤销，打开 `~/.claude/settings.json`，在 `hooks` 的 `PermissionRequest` 里删掉命令指向 Agentic Complex 的那一条，其他条目留着。
