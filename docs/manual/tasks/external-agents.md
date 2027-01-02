---
id: external-agents
group: tasks
title: 外部智能体接入
order: 3
plugin: external_access
target: {"page":"features","item":"plugins.external_access"}
related: other-kernels, screen-awareness, memory, reminders
---

让你电脑上的其他智能体和脚本，比如 Claude Code 和 Codex，能让她说话、做动作、请她提醒你；也让你已经有的聊天机器人借她的身体和声音跟你对话。默认关着。

比如 Claude Code 跑完一个很长的任务，可以让她过来告诉你一声。这和[外部 AI 引擎接入](other-kernels.md)相反：那边是用 Claude Code 来当她的大脑，这边是别的程序来找她。

## 它们能做什么

| 能做的 | 说明 | 要你同意吗 |
| --- | --- | --- |
| 让她转告一件事 | 她用自己的话说，用你的模型额度 | 不用 |
| 让她照着念 | 一字不改，最多 2000 字，可以指定情绪 | 不用 |
| 让她做一个动作 | 只能从她会的动作里选 | 不用 |
| 让她走到别处 | 左、右、中间、近一点、远一点、最后面 | 不用 |
| 让她做表情、看向你 | 最长 10 秒 | 不用 |
| 给她换装 | 换外观、改模组的开关，换了会留着 | 不用 |
| 听到她的动静 | 她说完了没有、动作做完了没有、你摸了她、她显示或隐藏、换了角色；没有对话内容 | 不用 |
| 暂时控制她 | 程序连着的时候，她不自己做动作、不走动、不主动说话 | 不用 |
| 让她跳舞 | 只能从你导入的舞蹈里选，要先打开[功能 › 舞蹈](app:features/plugins.dance) | 不用 |
| 停下 | 只停程序让她说的、做的和跳的，不打断她回答你 | 不用 |
| 提议一条提醒 | 出一张卡片，你允许才会保存。10 分钟没人理就作废 | 要 |
| 查提醒有没有被接受 | 只能查它自己提的 | 不用 |
| 搜索她对你的记忆 | 只查共享记忆，一次最多 10 条 | 不用 |
| 提议记住一件事 | 弹出卡片，你允许后进[共享记忆](../talk/memory.md) | 要 |
| 查你最近用了什么应用 | 见下面 | 不用 |
| 代替她跟你对话 | 你说的话发给它，由它回答，见[让机器人来驱动她](#让机器人来驱动她) | 要；你自己添加的机器人不再问 |

除了你在它驱动时说的话，它们不能读你和她的对话。它们也不能操作你的电脑、不能改设置。

你允许本机程序通过 WebSocket 驱动她后，在它的话题里点她，程序还能收到点击次数和点到的部位。切换到其他话题就不再发送这些点击。你在应用里添加的两种机器人只接收消息，点她不会自动发消息给它们。

你自己做的事总是优先：你拖她、放舞、开牌局时，程序让她做的动作会停下或被拒绝；你让她做的动作还在等时，程序的动作也排不进来。她正在跟你说话、或正在做你让她做的动作时，程序不能让她跳舞。她跳舞时不说话，程序要她说的改成一张卡片。

她在免打扰、静音、专注计时，或被你隐藏时，你在开会或看全屏时，以及「主动交互」选了「仅响应对话」或没有可用的语音时，转告的话不念出来，改成一张卡片；你隐藏她时，只记进信箱。

> [!WARNING]
> 打开以后，接入的程序可以**直接**查到两样东西，不会再问你：
>
> - 她记住的关于你的事中，所有角色共享的部分。
> - 你最近 24 小时用过哪些应用、各用了多久，以及**窗口标题和网站域名**。只有同时打开了[屏幕感知](app:features/plugins.screen_awareness)和[读取屏幕文字](app:features/wintext)，才有这一项。
>
> 密钥、邮箱、电话、银行卡号和证件号会先遮住。窗口标题里仍可能有文件名、邮件主题或聊天对象。读到以后，这些内容会随那个程序发给它自己的模型。

不会给出去的有：你打的字、按过的键、窗口和网页里的正文。[排除名单](../privacy/filters.md)里的应用和网站、无痕窗口也不会出现。免打扰时，什么都查不到。

不想让它们看到窗口标题，关掉[读取屏幕文字](app:features/wintext)就行，其他几项照常能用。

## 打开它

1. 先打开[AI 对话](app:features/plugins.light_ai)。
2. 打开[功能 › 外部智能体接入](app:features/plugins.external_access)，等几秒。
3. 在它的详情里复制一段配置，粘贴到你的智能体的设置文件。Claude Code、Gemini CLI、Cursor 用第一段，Codex 用第二段。
4. 重新打开那个智能体，跟它说：「让我的桌面角色跟我说一声你好」。

她开口，或者身边出现一张卡片，就是接上了。

不需要系统权限。

## 让机器人来驱动她

你已经有一个聊天机器人或智能体时，可以让它来回答你：你照常打字或说话，话发给它，它的回答由她说出来，表情和口型照旧。她的走动、坐下、被你摸了的反应还是她自己的。

1. 在[功能 › 外部智能体接入](app:features/plugins.external_access)的详情里点「添加」。
2. 选类型，填名字、地址和密钥。各家怎么填见下表。
3. 点「让它来」。对话页会打开一个用它名字命名的话题，她身边出现一个链环图标。

| 你用的 | 类型 | 在它那边 | 地址 |
| --- | --- | --- | --- |
| AstrBot | 聊天机器人框架 | 新建 OneBot v11 机器人，设好反向 WebSocket 的端口和 Token | `ws://127.0.0.1:6199/ws` |
| NoneBot | 聊天机器人框架 | 装 OneBot 适配器，在配置里写 `ONEBOT_ACCESS_TOKEN` | `ws://127.0.0.1:8080/onebot/v11/ws` |
| Koishi | 聊天机器人框架 | 装 `adapter-onebot`，协议选 `ws-reverse`，账号填 `1001` | `ws://127.0.0.1:5140/onebot` |
| LangBot | 聊天机器人框架 | 新建 OneBot v11 机器人，必须设 Token | 复制它给出的地址，把 `http` 换成 `ws` |
| Hermes Agent | 智能体接口 | 打开 API Server，设好密钥 | `http://127.0.0.1:8642/v1` |
| 其他有 OpenAI 兼容接口的 | 智能体接口 | 照它的说明取得密钥 | 填到 `/chat/completions` 之前为止 |

端口是各家的默认值，你改过就填改过的。机器人在外网时，地址要以 `https://` 或 `wss://` 开头，免得密钥在路上被人看到。机器人把你认作 `1002`；它设了白名单或管理员时，把这个号加进去，或在「你的编号」里填你在它那边已有的号。

它驱动时：

- 只有你打的字和说的话会发给它，快速输入框里写着它的名字。屏幕画面、文件、拖进来的内容和你选中的内容不发，对选中内容点「记住」「提醒」也一样；这时发不出去，会告诉你原因。
- 你们的对话单独存在它的话题里。她不会把它记进记忆，也不影响她的心情和每日简报。
- 你点她给出的提议按钮，或回答她自己问你的问题时，由她自己回答，不会发给机器人。
- 换到别的话题，回答你的就是她自己；换回来，又是它。
- 点「停止」或开口打断，她马上停下。机器人那边可能还会把这次回答写完，它的用量由它算。通过聊天机器人框架接入的，你接着说的话会等这次回答写完再发给它：它停下五秒没有新内容就算写完，最多等到这次提问满三分钟。这是免得旧回答被当成新问题的答案；过了三分钟它还没写完的，剩下的会算进新问题的回答里。
- 不需要你给她设置对话模型，用的是那个机器人自己的模型和额度。

想让她自己回来，点对话页、功能详情或她身边链环图标上的「收回」。机器人断开、你隐藏她、换角色、归档或删除它的话题，也会让她变回自己；隐藏时「让它来」点不了。话题没删的话会留着，但它没接上时那里没人回答。重新打开应用后不会自动接上，要再点一次「让它来」。

改了机器人的资料或移除它，会立刻断开。换了类型，或者把地址改到另一台服务器、另一个端口，应用就当它是另一个机器人：原来保存的密钥会删掉，要填新的密钥，对话也从新话题开始。之前的对话不会发给新的服务器。

想让她跟着机器人的话变表情，把这段加进机器人的人设：

```text
在一句话前面可以写一个表情标记，它不会被念出来：[emotion:happy]。可用的有 happy、sad、angry、surprised、afraid、shy、worried、puzzled、serious、confident、sulky、disdain、hurt、sleepy、calm。没有明显情绪时不写。
```

## 断开

关掉[外部智能体接入](app:features/plugins.external_access)。几秒后，所有程序都只会得到这项功能没有打开的答复。应用会把你粘贴进 Claude Code、Codex、Gemini CLI 和 Cursor 设置文件的那一段删掉，文件里别的内容不动。

粘贴到其他程序里的，或者设置文件读不出来时，要你自己删；留着也不会出错。以后再打开这项功能，要重新粘贴一次。

> [!NOTE]
> 不能只断开其中一个程序。只要开着，用你这个账户运行的程序都能接入。要驱动她的程序例外：每一个都要你同意，选过「以后都行，不再问」的可以在功能详情里撤销。

## 常见问题

**它说连不上**：应用要开着，这个开关也要开着。刚打开时等几秒，再重新启动那个智能体。

**它说动作没有做**：她被隐藏、专注计时进行中，或者你在开会、看全屏时，不做动作。她坐在你放的地方时，也不会自己起来。

**它说查不到应用使用情况**：「屏幕感知」或「读取屏幕文字」没有打开，或者正在免打扰。

**提议的记忆没有出现**：你以前否决或删除过同样的内容时，会直接拒绝。关了「自动记录」时，也不收新的。

**卡片上的来源能信吗**：来源名字是那个程序自己报的，只能当参考。提醒和记忆都要看过内容再同意。

<!-- web -->

## 接上智能体

打开功能以后，应用会放好一个命令行程序。关掉功能后它还在原处，免得接过的智能体每次启动都报错；这时它只回答这项功能没有打开，什么都查不到，也什么都做不了。

| 系统 | 位置 |
| --- | --- |
| macOS | `~/Library/Application Support/local.agenticcomplex.companion/bin/agentic-complex` |
| Windows | `%APPDATA%\local.agenticcomplex.companion\bin\agentic-complex.cmd` |

功能的详情里有两段配置，路径已经填好，点「复制」就能拿走：

| 智能体 | 用哪一段 | 粘贴到哪个文件 |
| --- | --- | --- |
| Claude Code | 第一段 | `~/.claude.json` |
| Gemini CLI | 第一段 | `~/.gemini/settings.json` |
| Cursor | 第一段 | `~/.cursor/mcp.json` |
| Codex | 第二段 | `~/.codex/config.toml` 的末尾 |

粘贴完重新启动那个智能体。其他支持 stdio 方式 MCP 服务器的程序，多半也用第一段。

第一段在 macOS 上是这样：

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

文件里已经有 `mcpServers` 时，只把 `agentic-complex` 这一项加进去，不要再写一个 `mcpServers`。Windows 上，`command` 是 `cmd`，`args` 依次是 `/c`、`agentic-complex.cmd` 的完整路径、`mcp`，复制到的就是这样。

### 在脚本里用

同一个程序也能直接当命令用，比如编译完让她说一声：

```bash
AC="$HOME/Library/Application Support/local.agenticcomplex.companion/bin/agentic-complex"
make && "$AC" --source build character-notify "编译完成，没有报错"
```

`--source` 是显示在卡片上的来源名，要写在子命令前面。

| 子命令 | 作用 | 参数 |
| --- | --- | --- |
| `character-notify` | 用她自己的话转告 | 内容，最多 2000 字 |
| `character-say` | 照着念 | 内容，最多 2000 字；`--emotion` 可选 `happy`、`sad`、`angry`、`surprised`、`afraid`、`shy`、`worried`、`puzzled`、`serious`、`confident`、`sulky`、`disdain`、`hurt`、`sleepy`、`calm` |
| `character-motions` | 列出能做的动作：`phrases` 是通用的说法，每个角色都差不多；`actions` 是当前角色自己的动作，带编号、名字和时长 | 无 |
| `character-motion` | 做一个动作 | 一个说法、名字或编号；`--seconds` 1–6，默认 3，同一个说法有几个动作时挑时长最接近的 |
| `character-move` | 走到别处 | `left`、`right`、`center`、`closer`、`farther`、`back`；左右以你看屏幕的方向算 |
| `character-face` | 做表情、看向哪里，至少给一项 | `--expression` 可选 `happy`、`laugh`、`sad`、`surprised`、`think`、`puzzled`、`confident`、`smug`、`relaxed`；`--look-at` 可选 `user`、`own_hand`；`--seconds` 0.2–10，默认 3 |
| `character-outfits` | 列出能换的外观、模组开关和她现在穿的 | 无 |
| `character-outfit` | 换装，至少给一项 | `--appearance` 外观编号；`--mods` 一段 JSON，比如 `{"appearance":"编号","values":{"开关编号":1}}` |
| `character-dances` | 列出你导入的舞蹈 | 无 |
| `character-dance` | 跳一支舞；第一次要先准备一会儿 | 舞蹈编号 |
| `character-stop` | 停下程序让她说的、做的和跳的 | 无 |
| `events` | 一直运行，她有动静就打印一行 JSON | `--hold` 在运行期间控制她 |
| `reminder-propose` | 提议提醒 | 内容，最多 200 字；时间，写成 `2026-12-24T09:00`，按这台电脑的时间算，366 天以内 |
| `reminder-status` | 查提醒的处理结果 | 提议时返回的编号 |
| `memory-search` | 搜索记忆 | 关键词；`--limit` 最多 10，默认 5 |
| `memory-propose` | 提议记住一件事 | 内容，最多 500 字；`--kind` 可选 `fact`、`preference`、`experience` |
| `timeline-query` | 查应用使用情况 | `--since`、`--until`，写成 `2026-12-24T09:00`；默认最近 1 小时，一次最多 24 小时 |

### 听她的动静、控制她

`events` 打印的每一行都是一个 JSON 对象，`event` 是种类：

| `event` | 什么时候 | 带着什么 |
| --- | --- | --- |
| `state` | 刚接上 | `visible` 她是否显示，`character` 当前角色，`held` 有没有程序在控制她 |
| `said` | 程序让她说的话开始、结束 | `line_id`，和 `character-say` 返回的一样；`phase` 是 `running`、`completed` 或 `cancelled` |
| `moved` | 程序让她做的动作有进展 | `behavior_id`，和 `character-motion`、`character-move` 返回的一样；`phase` 最后是 `completed`、`cancelled` 或 `rejected`，后两种的原因在 `reason` |
| `danced` | 程序让她跳的舞开始、结束 | `dance_id`，和 `character-dance` 返回的一样；`phase` 是 `running`、`completed`、`cancelled` 或 `rejected`，没跳成的原因在 `reason` |
| `touched` | 你摸了、捏了、拖了她，或朝她滋了水 | `kind` 是 `pat`、`pinch`、`drag` 或 `splash` |
| `visible` | 她显示或隐藏 | `on` |
| `character` | 换了角色 | `id` |
| `held` | 有程序开始或不再控制她 | `on` |
| `alive` | 10 秒没有别的动静 | 无 |
| `over` | 断开了，不会再有 | 无 |

加上 `--hold`，在这个命令结束以前，她不自己做动作、不走动，也不主动跟你说话；你叫她、摸她，她照常回应，提醒，还有智能体会话等你批准或做完了，她也照常说。同一时间只有一个程序能控制她，第二个会得到 `held_by_other`。命令结束，或者程序被强行关掉，她马上恢复自己活动；程序卡住不动的，最多 40 秒后恢复。Windows 上强行关掉时要连它启动的子进程一起结束，比如 `taskkill /T /F /PID 进程号`，否则控制会继续。你隐藏她、换角色、关掉这个功能时，控制马上结束。关掉这个功能时，程序让她说的、做的和跳的也一起停下。

### 用自己写的程序连着她

程序要一直连着她，又要让她说话、又要听她的动静时，用 WebSocket 比反复运行命令方便。地址和钥匙在这个文件里：

| 系统 | 文件 |
| --- | --- |
| macOS | `~/Library/Application Support/AgenticComplex/agentd/integration-runtime.json` |
| Windows | `%LOCALAPPDATA%\Agentic Complex\agentd\integration-runtime.json` |

钥匙每次启动应用都会换，连不上时重新读一次文件。功能没有打开时，`integration_token` 是 `null`。下面这段先报上名字，再让她念一句，然后一直打印她的动静：

```python
import json
from pathlib import Path
from websockets.sync.client import connect

file = Path.home() / "Library/Application Support/AgenticComplex/agentd/integration-runtime.json"
runtime = json.loads(file.read_text(encoding="utf-8"))
address = runtime["base_url"].replace("http", "ws", 1) + "/integration/ws"
key = {"Authorization": "Bearer " + str(runtime["integration_token"])}

with connect(address, additional_headers=key, proxy=None) as ws:
    def call(number, method, **params):
        ws.send(json.dumps({"jsonrpc": "2.0", "id": number, "method": method, "params": params}))

    call(1, "hello", name="my-bot")
    call(2, "say", text="你好，我接上了", emotion="happy")
    for message in ws:
        print(message)
```

每条消息是一个 JSON-RPC 2.0 对象。她的动静不带 `id`，`method` 就是上表的 `event`。能用的方法和参数如下，取值范围和上面的子命令一样，时间写成从 1970 年起的秒数：

| 方法 | 参数 |
| --- | --- |
| `hello` | `name` 你的程序叫什么，只用字母、数字、`.`、`_`、`-`，不能只是 `.`，也不能有两个连着的点 |
| `notify` | `text` |
| `say` | `text`，`emotion` 可不写 |
| `motions`、`outfits`、`dances`、`stop` | 无 |
| `motion` | `phrase`，`seconds` 可不写 |
| `move` | `where` |
| `face` | `expression`、`look_at` 至少给一项，`seconds` 可不写 |
| `outfit` | `appearance`、`mods` 至少给一项 |
| `dance` | `dance` |
| `propose_reminder` | `text`，`due_at` |
| `reminder_state` | `request_id` |
| `search_memory` | `q`，`limit` 可不写 |
| `propose_fact` | `text`，`kind` 可不写 |
| `timeline` | `since`、`until`，都可不写 |
| `hold` | 无。开始控制她 |
| `release` | 无。不再控制她，断开连接也一样 |
| `pilot` | `key` 可不写。请求驱动她，见下面 |
| `reply` | `turn`，加上 `delta` 或 `done`。驱动时回答你 |

#### 驱动她

程序先用 `hello` 报上名字，再调用 `pilot`。你会看到一张卡片；你决定以后，程序才收到答复：`accepted` 是真就开始驱动，不是真时原因在 `reason`。你选了「以后都行，不再问」时，答复里还有一个 `key`，程序存好它，下次带上就不再出卡片。只同意了这一次时没有 `key`，下次还会出卡片。带着有效的 `key` 连上时，答复里也没有新的 `key`，原来那个继续用。

`hello` 的结果中，`methods` 列出可调用的方法，`pilot_events` 列出获准驱动后能收到的额外通知。

| `method` | 什么时候 | 带的内容 |
| --- | --- | --- |
| `user.message` | 你对她说了一句 | `turn` 这一轮的编号，`text`，`source` 是打字还是说话；你引用了某句话时还有 `quote` |
| `user.tap` | 在它的话题里点她让她回应 | `count` 是合并后的点击次数，`region` 是单击时点到的部位（如 `arm`）。连点或部位不明时为 `null` |
| `turn.cancelled` | 你停下了它，或打断了它 | `turn`，`heard` 是你已经听到的部分 |

`user.tap` 只通知当前驱动她的连接。点击没有 `turn`，程序想让她回应时可以调用 `say` 或 `motion`。点她打开快速输入、双击打开对话都不会发送这条通知。摸头、捏脸等动作另有公共的 `touched` 通知。

用 `reply` 回答：每写出一段就发一次 `delta`，她边收边说，最后发 `done`。`delta` 里可以写 `[emotion:happy]` 这样的表情标记。在上面那段程序里，把 `call(2, …)` 以后的几行换成这些，她就会重复你说的话：

```python
    call(2, "pilot")
    for message in ws:
        message = json.loads(message)
        if message.get("method") == "user.message":
            turn = message["params"]["turn"]
            call(3, "reply", turn=turn, delta="[emotion:happy]你说的是：")
            call(4, "reply", turn=turn, delta=message["params"]["text"], done=True)
```

这一轮已经结束时，`reply` 得到 `turn_over`。`done` 表示程序写完了，语音可能还在播放。`said` 只跟踪通过 `say` 或 `notify` 发起的语音。

网页连不上这个地址。

`timeline-query` 按 10 分钟一段给出每个应用的用时，每段里一个应用最多带 3 个窗口标题和 3 个域名。连续 10 分钟没有点击、打字和切换窗口，之后的时间不再算给任何应用。
