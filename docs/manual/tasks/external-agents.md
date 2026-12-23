---
id: external-agents
group: tasks
title: 外部智能体接入
order: 3
plugin: external_access
target: {"page":"features","item":"plugins.external_access"}
related: other-kernels, screen-awareness, memory, reminders
---

让你电脑上的其他智能体，比如 Claude Code 和 Codex，能找她说话、请她提醒你。默认关着。

比如 Claude Code 跑完一个很长的任务，可以让她过来告诉你一声。这和[外部 AI 引擎接入](other-kernels.md)相反：那边是用 Claude Code 来当她的大脑，这边是别的程序来找她。

## 它们能做什么

| 能做的 | 说明 | 要你同意吗 |
| --- | --- | --- |
| 让她转告一件事 | 她用自己的话说，用你的模型额度 | 不用 |
| 让她照着念一句 | 一字不改，最多 200 字 | 不用 |
| 让她做一个动作 | 只能从她会的动作里选，最长 6 秒 | 不用 |
| 提议一条提醒 | 出一张卡片，你允许才会保存。10 分钟没人理就作废 | 要 |
| 查提醒有没有被接受 | 只能查它自己提的 | 不用 |
| 搜索她对你的记忆 | 一次最多 10 条 | 不用 |
| 提议记住一件事 | 先放进[记忆](../talk/memory.md)页的「等你确认」 | 要 |
| 查你最近用了什么应用 | 见下面 | 不用 |

它们不能读你和她的对话，不能操作你的电脑，也不能改设置。

她在免打扰、静音，或被你隐藏时，以及你在打字、开会或看全屏时，转告的话不念出来，改成一张卡片。

> [!WARNING]
> 打开以后，接入的程序可以**直接**查到两样东西，不会再问你：
>
> - 她记住的关于你的事。
> - 你最近 24 小时用过哪些应用、各用了多久，以及**窗口标题和网站域名**。只有同时打开了[屏幕感知](app:features/plugins.screen_awareness)和[记录操作时间线](app:features/actions)，才有这一项。
>
> 窗口标题里可能有文件名、邮件主题或聊天对象。读到以后，这些内容会随那个程序发给它自己的模型。

不会给出去的有：你打的字、按过的键、窗口和网页里的正文。[排除名单](../privacy/filters.md)里的应用和网站、无痕窗口也不会出现。免打扰时，什么都查不到。

不想让它们看到窗口标题，关掉[记录操作时间线](app:features/actions)就行，其他几项照常能用。

## 打开它

1. 先打开[AI 对话](app:features/plugins.light_ai)或[外部 AI 引擎接入](app:features/plugins.harness_bridge)。
2. 打开[功能 › 外部智能体接入](app:features/plugins.external_access)，等几秒。
3. 把你的智能体接上。这一步要在终端里运行一条命令，命令在文档站本页的后半部分。
4. 重新打开那个智能体，跟它说：「让我的桌面角色跟我说一声你好」。

她开口，或者身边出现一张卡片，就是接上了。

不需要系统权限。

## 断开

关掉[外部智能体接入](app:features/plugins.external_access)。几秒后，所有程序都连不上了，写进 Claude Code、Codex 等设置里的那一条也会自动删掉。

> [!NOTE]
> 不能只断开其中一个程序。只要开着，用你这个账户运行的程序都能接入。

## 常见问题

**它说连不上**：应用要开着，这个开关也要开着。刚打开时等几秒，再重新启动那个智能体。

**它说动作没有做**：她被隐藏，或者你在开会、看全屏时，不做动作。

**它说查不到应用使用情况**：「屏幕感知」或「记录操作时间线」没有打开，或者正在免打扰。

**提议的记忆没有出现**：你以前否决过同样的内容时，会直接拒绝。关了「自动记录」时，也不收新的。

**卡片上的来源能信吗**：来源名字是那个程序自己报的，只能当参考。提醒和记忆都要看过内容再同意。

<!-- web -->

## 接上智能体

打开功能以后，应用会放好一个命令行程序。关掉功能时，它会被删除。

| 系统 | 位置 |
| --- | --- |
| macOS | `~/Library/Application Support/local.agenticcomplex.companion/bin/agentic-complex` |
| Windows | `%APPDATA%\local.agenticcomplex.companion\bin\agentic-complex.cmd` |

它能替你改好四种智能体的用户设置。先不带 `--write` 运行，只看会改什么。

macOS：

```bash
AC="$HOME/Library/Application Support/local.agenticcomplex.companion/bin/agentic-complex"
"$AC" install-mcp --client claude
"$AC" install-mcp --client claude --write
```

Windows（PowerShell）：

```powershell
$AC = "$env:APPDATA\local.agenticcomplex.companion\bin\agentic-complex.cmd"
& $AC install-mcp --client claude
& $AC install-mcp --client claude --write
```

最后一条的结果里有 `"written": true`，就是写好了。

| 智能体 | `--client` | 改哪个文件 |
| --- | --- | --- |
| Claude Code | `claude` | `~/.claude.json`，通过 `claude mcp add-json` 写入 |
| Codex | `codex` | `~/.codex/config.toml` |
| Gemini CLI | `gemini` | `~/.gemini/settings.json` |
| Cursor | `cursor` | `~/.cursor/mcp.json` |

写完后重新启动那个智能体。

### 接其他智能体

任何支持 stdio 方式 MCP 服务器的程序都能接。命令写上面的完整路径，参数写 `mcp`：

```json
{
  "mcpServers": {
    "agentic-complex": {
      "command": "/Users/<你的用户名>/Library/Application Support/local.agenticcomplex.companion/bin/agentic-complex",
      "args": ["mcp"]
    }
  }
}
```

Windows 上，`command` 写 `cmd`，`args` 依次写 `/c`、`agentic-complex.cmd` 的完整路径、`mcp`。

自己手动加的条目，名字是 `agentic-complex`、路径和参数也照上面写时，关掉功能会从 Claude Code、Codex、Gemini CLI 和 Cursor 里自动删除。其他程序里的要自己删。

### 在脚本里用

同一个程序也能直接当命令用，比如编译完让她说一声：

```bash
make && "$AC" --source build character-notify "编译完成，没有报错"
```

`--source` 是显示在卡片上的来源名，要写在子命令前面。

| 子命令 | 作用 | 参数 |
| --- | --- | --- |
| `character-notify` | 用她自己的话转告 | 内容，最多 2000 字 |
| `character-say` | 照着念 | 内容，最多 200 字 |
| `character-motions` | 列出能做的动作 | 无 |
| `character-motion` | 做一个动作 | 动作名；`--seconds` 1–6，默认 3 |
| `reminder-propose` | 提议提醒 | 内容，最多 200 字；时间，写成 `2026-12-24T09:00`，按这台电脑的时间算，366 天以内 |
| `reminder-status` | 查提醒的处理结果 | 提议时返回的编号 |
| `memory-search` | 搜索记忆 | 关键词；`--limit` 最多 10，默认 5 |
| `memory-propose` | 提议记住一件事 | 内容，最多 500 字；`--kind` 可选 `fact`、`preference`、`experience` |
| `timeline-query` | 查应用使用情况 | `--since`、`--until`，写成 `2026-12-24T09:00`；默认最近 1 小时，一次最多 24 小时 |

`timeline-query` 按 10 分钟一段给出每个应用的用时，每段里一个应用最多带 3 个窗口标题和 3 个域名。
