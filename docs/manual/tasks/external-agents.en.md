---
id: external-agents
group: tasks
title: External Agent Access
order: 3
plugin: external_access
target: {"page":"features","item":"plugins.external_access"}
related: other-kernels, screen-awareness, memory, reminders
---

Let other agents and scripts on your computer, such as Claude Code and Codex, have the Operator speak, move and remind you. A chatbot you already have can also talk with you through her body and voice. It is off by default.

For example, when Claude Code finishes a long task, it can have her come over and tell you. This is the reverse of [External AI Engines](other-kernels.en.md): there, Claude Code is her brain; here, other programs come to her.

## What they can do

| What | Details | Needs your OK? |
| --- | --- | --- |
| Have her pass on a message | She says it in her own words, using your model quota | No |
| Have her read a line as written | Word for word, at most 2000 characters, with an emotion if you like | No |
| Have her do a motion | Only from the motions she knows | No |
| Have her walk somewhere else | Left, right, center, closer, farther or all the way back | No |
| Have her change her expression or look at you | At most 10 seconds | No |
| Change what she wears | Her appearance and the switches of its mods; it stays that way | No |
| Hear what happens to her | Whether she finished speaking or moving, that you touched her, that she is shown or hidden, that the Operator changed; no words of your chats | No |
| Control her for a while | While the program stays connected, she does no motions of her own, does not walk around and does not speak up | No |
| Have her dance | Only the dances you imported, with [Dance](app:features/plugins.dance) on | No |
| Stop | Only what programs had her say, do and dance; her answers to you go on | No |
| Suggest a reminder | A card appears, and the reminder is saved only if you allow it. If nobody answers within 10 minutes, it is dropped | Yes |
| Check whether a reminder was accepted | Only for reminders it suggested itself | No |
| Search what she remembers about you | Shared memories only, up to 10 results at a time | No |
| Suggest something to remember | A card asks you to approve it. The approved entry goes into [shared memory](../talk/memory.en.md) | Yes |
| Look up which apps you used recently | See below | No |
| Talk with you in her place | What you say goes to it and it answers; see [Let a bot drive her](#let-a-bot-drive-her) | Yes; not again for a bot you added yourself |

Except for what you say while one drives her, they cannot read your chats with her. They cannot control your computer or change settings either.

A local program you allow to drive her over WebSocket also receives the number and location of taps on her while you are in its topic. Switching topics stops these notifications. Tapping her sends no message to either type of bot you can add in the app.

What you do yourself always comes first: while you drag her, play a dance or play cards with her, a motion from a program stops or is refused, and it cannot take the place of a motion you asked for that still waits. A program cannot have her dance while she talks to you or does what you asked. She does not speak while she dances; what a program has her say then shows as a card.

When she is in Do Not Disturb, muted, hidden by you or keeping you company in a focus session, while you are in a meeting or use an app in full screen, and when Proactive Interaction is set to “Only When Asked” or no voice is available, messages passed on are not spoken. They become a card instead; while she is hidden they only go to the Mailbox.

> [!WARNING]
> Once it is on, connected programs can look up two things **directly**, without asking you again:
>
> - Memories about you that all characters share.
> - Which apps you used in the last 24 hours, for how long, and their **window titles and website domains**. This is available only when both [Screen Awareness](app:features/plugins.screen_awareness) and [Read Text on Screen](app:features/wintext) are on.
>
> Keys, email addresses, phone numbers, card numbers and ID numbers are masked first. Window titles can still contain file names, email subjects or chat contacts. Once read, they go with that program to its own model.

What is never given out: what you type, the keys you press, and the body text of windows and web pages. Apps and websites on the [Exclusion List](../privacy/filters.en.md) and private windows do not appear either. While Do Not Disturb is on, nothing can be looked up.

If you do not want them to see window titles, turn off [Read Text on Screen](app:features/wintext). Everything else still works.

## Turn it on

1. First turn on [AI Chat](app:features/plugins.light_ai).
2. Turn on [Features › External Agent Access](app:features/plugins.external_access) and wait a few seconds.
3. In its details, copy a block of configuration and paste it into your agent’s settings file. Claude Code, Gemini CLI and Cursor take the first block, Codex the second.
4. Restart that agent and tell it: “Have my desktop character say hello to me”.

When she speaks, or a card appears next to her, it is connected.

No system permissions are needed.

## Let a bot drive her

When you already have a chatbot or an agent, it can be the one that answers you. You type or speak as usual, your words go to it, and she says its answer with her own voice, expressions and lip movement. How she walks, sits and reacts to your touch stays her own.

1. In the details of [Features › External Agent Access](app:features/plugins.external_access), click “Add”.
2. Pick the type and enter a name, the address and the key. The table below says what to enter for each.
3. Click “Let it drive”. The chat page opens a topic with its name, and a link icon appears beside her.

| What you use | Type | On its side | Address |
| --- | --- | --- | --- |
| AstrBot | Chatbot framework | Create a OneBot v11 bot and set the port and token of its reverse WebSocket | `ws://127.0.0.1:6199/ws` |
| NoneBot | Chatbot framework | Install the OneBot adapter and set `ONEBOT_ACCESS_TOKEN` | `ws://127.0.0.1:8080/onebot/v11/ws` |
| Koishi | Chatbot framework | Install `adapter-onebot`, choose the protocol `ws-reverse` and enter `1001` as the account | `ws://127.0.0.1:5140/onebot` |
| LangBot | Chatbot framework | Create a OneBot v11 bot; it needs a token | Copy the address it shows and change `http` to `ws` |
| Hermes Agent | Agent API | Turn on its API server and set a key | `http://127.0.0.1:8642/v1` |
| Anything else with an OpenAI-compatible API | Agent API | Get a key as its guide says | Everything before `/chat/completions` |

The ports are the defaults; if you changed one, enter yours. For a bot outside your home network, the address must start with `https://` or `wss://`, so that nobody can read the key on the way. The bot knows you as `1002`. If it has an allowlist or administrators, add that number there, or enter the number you already have there as “Your number”.

While it drives her:

- Only what you type and say is sent to it, and Quick Input shows its name. Your screen, files, selections and what you drop on her are not, also when you click “Remember” or “Remind” on a selection; such a message is not sent, and you are told why.
- Your conversation with it is kept in its own topic. It does not go into her memory and does not change her mood or the Daily Report.
- When you click a button with a suggestion of hers or answer a question she asked you, she answers that herself; the bot does not get it.
- In any other topic she answers you herself. Go back to its topic and it answers again.
- When you click Stop or speak over her, she stops at once. The bot may still finish writing that answer, which counts toward its own usage. With a chatbot framework, what you say next goes out once that answer is finished: when the bot has added nothing for five seconds, or at the latest three minutes after you asked. This is so that an old answer is not taken for the answer to a new question; if the bot is still writing after three minutes, the rest counts as part of the new answer.
- She needs no chat model of her own for this. The bot uses its own model and quota.

To have her back, click “Take back” on the chat page, in the feature’s details, or on the link icon beside her. She is also herself again when the bot disconnects, when you hide her, when you change the Operator, and when you archive or delete the bot’s topic; “Let it drive” does not work while she is hidden. Unless you delete it, the bot’s topic stays, but nobody answers there while the bot is not connected. It does not connect by itself after you restart the app; click “Let it drive” again.

Changing a bot’s details or removing it disconnects it at once. If you change its type or point its address at another server or port, the app treats it as another bot: the saved key is removed, so enter the key for the new one, and a new topic begins. The new server gets nothing of the earlier conversation.

To have her expression follow what the bot says, add this to the bot’s prompt:

```text
You may put one expression marker before a sentence. It is not read aloud: [emotion:happy]. The names are happy, sad, angry, surprised, afraid, shy, worried, puzzled, serious, confident, sulky, disdain, hurt, sleepy, calm. Write none when there is no clear feeling.
```

## Disconnect

Turn off [External Agent Access](app:features/plugins.external_access). A few seconds later, every program is only told that the feature is off. The app takes the block you pasted out of the settings files of Claude Code, Codex, Gemini CLI and Cursor and leaves the rest of each file as it is.

Delete it yourself from any other program, or when a settings file cannot be read; left there, it causes no error. If you turn the feature on again, paste the block again.

> [!NOTE]
> You cannot disconnect only one program. While it is on, any program running under your user account can connect. Driving her is the exception: each program needs your OK, and one you chose “Always allow, don’t ask again” for can be taken off in the feature’s details.

## Common questions

**It says it cannot connect**: the app must be running, and this switch must be on. Right after you turn it on, wait a few seconds, then restart that agent.

**It says the motion was not done**: she does no motions while she is hidden or a focus session is running, or while you are in a meeting or watching something full screen. She does not get up from a place you put her either.

**It says app usage cannot be found**: “Screen Awareness” or “Read Text on Screen” is not on, or Do Not Disturb is on.

**A suggested memory does not show up**: if you rejected or deleted the same content before, it is turned down at once. When “Auto Record” is off, no new ones are taken either.

**Can I trust the source on the card**: the source name is what that program says about itself. Take it only as a hint. Read reminders and memories before you agree.

<!-- web -->

## Connect an agent

When you turn the feature on, the app puts a command-line program in place. It stays there when you turn the feature off, so that agents you connected do not report an error at each start; it then only answers that the feature is off, and gives and does nothing.

| System | Location |
| --- | --- |
| macOS | `~/Library/Application Support/local.agenticcomplex.companion/bin/agentic-complex` |
| Windows | `%APPDATA%\local.agenticcomplex.companion\bin\agentic-complex.cmd` |

The feature’s details show two blocks of configuration with the path filled in. Click “Copy” to take one:

| Agent | Which block | File to paste it into |
| --- | --- | --- |
| Claude Code | The first | `~/.claude.json` |
| Gemini CLI | The first | `~/.gemini/settings.json` |
| Cursor | The first | `~/.cursor/mcp.json` |
| Codex | The second | The end of `~/.codex/config.toml` |

Then restart that agent. Other programs that support MCP servers over stdio mostly take the first block too.

On macOS the first block looks like this:

```json
{
  "mcpServers": {
    "agentic-complex": {
      "command": "/Users/<your user name>/Library/Application Support/local.agenticcomplex.companion/bin/agentic-complex",
      "args": ["mcp"]
    }
  }
}
```

If the file already has `mcpServers`, add only the `agentic-complex` entry to it, not a second `mcpServers`. On Windows, `command` is `cmd` and `args` are `/c`, the full path of `agentic-complex.cmd`, and `mcp`, in that order; that is what you copy there.

### Use it in scripts

The same program also works as a plain command, for example to have her tell you when a build is done:

```bash
AC="$HOME/Library/Application Support/local.agenticcomplex.companion/bin/agentic-complex"
make && "$AC" --source build character-notify "Build finished with no errors"
```

`--source` is the source name shown on the card. Put it before the subcommand.

| Subcommand | What it does | Arguments |
| --- | --- | --- |
| `character-notify` | Passes on a message in her own words | The content, at most 2000 characters |
| `character-say` | Reads a line as written | The content, at most 2000 characters; `--emotion` can be `happy`, `sad`, `angry`, `surprised`, `afraid`, `shy`, `worried`, `puzzled`, `serious`, `confident`, `sulky`, `disdain`, `hurt`, `sleepy` or `calm` |
| `character-motions` | Lists the motions she can do: `phrases` are common ways to say it, much the same for every Operator; `actions` are the current Operator’s own, each with an id, a name and its length | None |
| `character-motion` | Does a motion | A phrase, a name or an id; `--seconds` 1–6, default 3, picks the closest in length when a phrase fits several |
| `character-move` | Walks somewhere else | `left`, `right`, `center`, `closer`, `farther` or `back`; left and right as you see the screen |
| `character-face` | Changes her expression or where she looks; give at least one | `--expression` can be `happy`, `laugh`, `sad`, `surprised`, `think`, `puzzled`, `confident`, `smug` or `relaxed`; `--look-at` can be `user` or `own_hand`; `--seconds` 0.2–10, default 3 |
| `character-outfits` | Lists the appearances, the mod switches and what she wears now | None |
| `character-outfit` | Changes what she wears; give at least one | `--appearance` with an appearance id; `--mods` with JSON such as `{"appearance":"id","values":{"switch id":1}}` |
| `character-dances` | Lists the dances you imported | None |
| `character-dance` | Plays a dance; the first time takes a while to prepare | The dance id |
| `character-stop` | Stops what programs had her say, do and dance | None |
| `events` | Keeps running and prints a line of JSON when something happens to her | `--hold` controls her while it runs |
| `reminder-propose` | Suggests a reminder | The content, at most 200 characters; the time, written as `2026-12-24T09:00` in this computer’s time, within 366 days |
| `reminder-status` | Checks what happened to a reminder | The number returned when it was suggested |
| `memory-search` | Searches memories | Keywords; `--limit` at most 10, default 5 |
| `memory-propose` | Suggests something to remember | The content, at most 500 characters; `--kind` can be `fact`, `preference` or `experience` |
| `timeline-query` | Looks up app usage | `--since`, `--until`, written as `2026-12-24T09:00`; default is the last hour, at most 24 hours at a time |

### Hear what happens to her, and control her

Each line `events` prints is a JSON object; `event` is its kind:

| `event` | When | What it carries |
| --- | --- | --- |
| `state` | Once connected | `visible`, whether she is shown; `character`, the current Operator; `held`, whether a program controls her |
| `said` | A line a program had her say begins or ends | `line_id`, the one `character-say` returned; `phase` is `running`, `completed` or `cancelled` |
| `moved` | A motion a program asked for goes on | `behavior_id`, the one `character-motion` or `character-move` returned; `phase` ends as `completed`, `cancelled` or `rejected`, the last two with a `reason` |
| `danced` | A dance a program asked for begins or ends | `dance_id`, the one `character-dance` returned; `phase` is `running`, `completed`, `cancelled` or `rejected`, with a `reason` when it did not go through |
| `touched` | You pat, pinch or drag her, or spray water at her | `kind` is `pat`, `pinch`, `drag` or `splash` |
| `visible` | She is shown or hidden | `on` |
| `character` | The Operator changed | `id` |
| `held` | A program begins or stops controlling her | `on` |
| `alive` | Nothing else happened for 10 seconds | Nothing |
| `over` | Disconnected; nothing more comes | Nothing |

With `--hold`, until the command ends, she does no motions of her own, does not walk around and does not speak to you unasked; she still answers when you talk to her or touch her, and still tells you your reminders and when an agent session waits for you or is done. Only one program can control her at a time; a second one gets `held_by_other`. When the command ends or its program is killed, she goes back to her own life at once; when the program hangs, within 40 seconds. On Windows, end a killed command together with the processes it started, for example `taskkill /T /F /PID <pid>`; otherwise the control goes on. Hiding her, changing the Operator and turning this feature off end the control at once. Turning it off also stops what programs had her say, do and dance.

### Stay connected from a program of your own

A program that stays with her, has her speak and hears what happens to her is easier to write with a WebSocket than with repeated commands. The address and the key are in this file:

| System | File |
| --- | --- |
| macOS | `~/Library/Application Support/AgenticComplex/agentd/integration-runtime.json` |
| Windows | `%LOCALAPPDATA%\Agentic Complex\agentd\integration-runtime.json` |

The key changes each time the app starts, so read the file again when a connection fails. While the feature is off, `integration_token` is `null`. This gives a name, has her read a line aloud, then prints everything that happens to her:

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
    call(2, "say", text="Hello, I am connected", emotion="happy")
    for message in ws:
        print(message)
```

Each message is one JSON-RPC 2.0 object. What happens to her has no `id`; its `method` is the `event` in the table above. These are the methods and their parameters. The values are those of the commands above; times are seconds since 1970:

| Method | Parameters |
| --- | --- |
| `hello` | `name`, what your program is called; letters, digits, `.`, `_` and `-` only, not just `.`, and no two dots in a row |
| `notify` | `text` |
| `say` | `text`; `emotion` is optional |
| `motions`, `outfits`, `dances`, `stop` | None |
| `motion` | `phrase`; `seconds` is optional |
| `move` | `where` |
| `face` | At least one of `expression` and `look_at`; `seconds` is optional |
| `outfit` | At least one of `appearance` and `mods` |
| `dance` | `dance` |
| `propose_reminder` | `text`, `due_at` |
| `reminder_state` | `request_id` |
| `search_memory` | `q`; `limit` is optional |
| `propose_fact` | `text`; `kind` is optional |
| `timeline` | `since` and `until`, both optional |
| `hold` | None. Begins to control her |
| `release` | None. Lets go of her, as closing the connection does |
| `pilot` | `key` is optional. Asks to drive her; see below |
| `reply` | `turn`, with `delta` or `done`. Answers you while it drives her |

#### Drive her

The program gives its name with `hello`, then calls `pilot`. You see a card, and the program gets its answer once you have decided: when `accepted` is true it drives her, otherwise `reason` says why not. If you chose not to be asked again, the answer also holds a `key`. Keep it and send it next time, and no card appears. If you allowed it this once only, there is no `key`, and a card appears next time too. When the program connects with a valid `key`, the answer holds no new one; the old one stays valid.

The result of `hello` lists available commands in `methods` and the extra notifications available to an authorized driver in `pilot_events`.

| `method` | When | What it carries |
| --- | --- | --- |
| `user.message` | You say something to her | `turn`, the id of this turn; `text`; `source`, typed or spoken; `quote` when you quoted a line |
| `user.tap` | You tap her for a reaction in the program’s topic | `count` gives the number of taps in the group. For a single tap, `region` identifies the part you tapped, such as `arm`. It is `null` for multiple taps or an unknown location |
| `turn.cancelled` | You stopped it or spoke over it | `turn`; `heard`, the part you had heard |

Only the current driver gets `user.tap`. A tap has no `turn`. The program can call `say` or `motion` to respond. Clicks that open Quick Input and double clicks that open Chat send no tap notification. Gestures such as patting her head and pinching her cheeks have a separate public `touched` notification.

Answer with `reply`: send a `delta` for each piece as you write it, and she speaks while they come in; send `done` at the end. A `delta` can hold an expression marker such as `[emotion:happy]`. In the program above, put these lines in place of `call(2, …)` and what follows it, and she repeats what you say:

```python
    call(2, "pilot")
    for message in ws:
        message = json.loads(message)
        if message.get("method") == "user.message":
            turn = message["params"]["turn"]
            call(3, "reply", turn=turn, delta="[emotion:happy]You said: ")
            call(4, "reply", turn=turn, delta=message["params"]["text"], done=True)
```

When that turn is already over, `reply` gets `turn_over`. Sending `done` ends the program’s text stream. Speech may still be playing. Only speech started by `say` or `notify` produces `said` notifications.

Web pages cannot connect to this address.

`timeline-query` gives the time spent in each app per 10-minute block. After 10 minutes without any clicks, typing or window changes, the time no longer counts toward an app. In each block, an app carries at most 3 window titles and 3 domains.
