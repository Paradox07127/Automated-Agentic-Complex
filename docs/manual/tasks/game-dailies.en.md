---
id: game-dailies
group: tasks
title: Game Dailies
order: 6
plugin: game_dailies
target: {"page":"features","item":"plugins.game_dailies"}
related: ai-chat, move-and-mouse, permissions
---

Press “Start” or say “do my dailies”, and she does your daily tasks with tools you installed yourself: MaaEnd for Arknights: Endfield, maa-cli for Arknights. Each game runs by itself, and both can run at once. The switch is in [Features › Game Dailies](app:features/plugins.game_dailies). It is off by default.

> [!WARNING]
> **Your account may be banned for good. Decide for yourself whether to use this.**
>
> - The terms of the Chinese servers of Endfield forbid playing with third-party software that Hypergryph did not make or authorize. Penalties include a permanent ban.
> - The terms of the global servers of Endfield name software that imitates user input as forbidden.
> - On 1 July 2026 Endfield announced that it was banning accounts that use third-party tools.
> - We have not checked the terms of Arknights. A third-party tool may break them just the same.
>
> We found no reliable report of a ban over MaaEnd. That does not make it safe.

> [!NOTE]
> Arknights, and Endfield on a Mac, have not been tried with the real game yet. Stay nearby the first time you use one.

Turn on [AI Chat](app:features/plugins.light_ai) first, then the switch of Game Dailies. Then pick your game under “Which game”; only the settings of that game show below. If you play both, switch over and get the other one ready too.

## Get ready for Endfield

1. Download MaaEnd from [its official release page](https://github.com/MaaEnd/MaaEnd/releases/latest) and unpack it. This app does not include MaaEnd and does not download it for you.
2. Open MaaEnd, connect it to the game as its guide says, set up a task list, run it once by hand, then close it. Give the system permissions it asks for to MaaEnd; this app does not need them.
3. In [Features › Game Dailies](app:features/plugins.game_dailies), pick Endfield and choose the folder that holds MaaEnd.
4. If MaaEnd has several configurations, choose the one to run. With only one, there is nothing to choose.

Keep the web service on in the settings of MaaEnd (it is on by default). She uses it to follow the run and to stop it.

## Get ready for Arknights

maa-cli is the command-line version of MAA. This app does not include it and does not download it for you. Run its commands in Terminal on macOS or in PowerShell on Windows.

1. Install [Git](https://git-scm.com/) first: maa-cli downloads the game’s resources with it. To do without, see “Without Git” below.
2. Install maa-cli:

   macOS (needs [Homebrew](https://brew.sh/)):

   ```bash
   brew install MaaAssistantArknights/tap/maa-cli
   ```

   Windows:

   ```powershell
   winget install maa-cli
   ```

3. Download MaaCore and its resources; they take about 650 MB once installed. If this fails on Windows, install the VC++ runtime first, as [maa-cli’s install guide](https://github.com/MaaAssistantArknights/maa-cli/blob/main/crates/maa-cli/docs/en-US/install.md) says, and try again:

   ```bash
   maa install
   ```

4. In [Features › Game Dailies](app:features/plugins.game_dailies), pick Arknights. maa-cli is usually found by itself; if not, click “Choose File” and pick its program file (`maa` on macOS, `maa.exe` or `maa-cli.exe` on Windows). “Find It” drops the file you picked and looks again.
5. Choose the server, then where the game runs:

| Where the game runs | For |
| --- | --- |
| Use the settings of maa-cli | You wrote a connection profile for maa-cli. Used by default when there is a `profiles/default` |
| PlayCover | macOS only. Turn on MaaTools for the game in PlayCover first. Not for the Bilibili server, which maa-cli does not support there |
| MuMu emulator | macOS only |
| Androws | Windows only |
| Another emulator | The computer needs `adb`, and it must run by its name on the command line |

For “PlayCover” and “Another emulator” you can enter a connection address; without one, maa-cli uses what it finds. Open the emulator yourself; she does not open it for you.

### Without Git

`maa dir config` shows the configuration folder of maa-cli. Make a file `cli.toml` in it with these three lines, then run `maa install`:

```toml
[resource.source]
type = "git"
backend = "libgit2"
```

### The standard dailies

You need no task list of your own; the app has one, the standard dailies. It starts the game, then does these in order. Each can be turned off under “Tasks to Do”; with all off it only starts the game:

| Task | How |
| --- | --- |
| Recruitment | Up to 4 recruitments; confirms 3, 4 and 5 stars, all for 9 hours. With a 6-star tag it picks nothing and leaves the choice to you. Refreshes poor tags; uses no Expedited Plan |
| Base shifts | Every facility; drones go to LMD; operators below 30% morale are relieved |
| Credit store | Visits friends, collects credit, shops. Buys Recruitment Permits first, and never Carbon, Furniture Parts, Expedited Plans or the tokens of a few operators |
| Spend sanity | Plays the stage you enter, or the last one played. Uses no sanity potions and no Originium |
| Collect rewards | Only the rewards of daily and weekly missions, not the mail |

To do it another way, write a [task list](https://github.com/MaaAssistantArknights/maa-cli/blob/main/crates/maa-cli/docs/en-US/config.md) of your own for maa-cli and choose it under “Task List”. The stage, the server and the tasks then come from your list, and their rows leave the settings.

## Start, follow, stop

In [Features › Game Dailies](app:features/plugins.game_dailies), pick the game first. The row with its name has a “Start” button, which turns into “Stop” during a run. The row says which task is under way, why it cannot start, or when it last ran and how that went. Open it to see how each task ended.

Or just tell her:

| You say | What she does |
| --- | --- |
| “Do my dailies” | Starts the game picked under “Which game” |
| “Do my Arknights dailies” | Starts the game you name, whichever one is picked. “Do both dailies” starts both |
| “How far are the dailies?” | Tells you which tasks are done and which one is under way. With nothing running, how the last run ended |
| “Stop the dailies” | Stops what is running. She says it has stopped only once that is certain |
| “What is on in my dailies?” | Lists the tasks of this configuration and which are on |
| “What does the base task do, and how is it set?” | Says what the task does, which options it has and what is chosen now |
| “Turn off visiting friends”, “Do not collect the mail” | Makes the change and tells you what it was. It holds for every later run; ask again to change it back |

About changing the setup:

- For Endfield she changes the one configuration you picked in MaaEnd, and MaaEnd has to be closed first. She can change only tasks the configuration has; add others in MaaEnd.
- What you typed in yourself, such as an account, a friend's name or a file path, she can neither see nor change. Fill it in in MaaEnd.
- For Arknights she can change which tasks the standard dailies do and the stage. A list you wrote yourself she can only read.

During a run, move the mouse onto her and an icon for the dailies appears beside her; hold the mouse over it to read the game and how many tasks are done. The icon hides while a fullscreen game is in front; ask her how far it is. At the end she says the result and shows a card: everything worked, or which tasks did not. Why a task did not work is in the log of the tool itself: the log of MaaEnd, or the folder that `maa dir log` shows.

To hear how it goes along the way, turn on [Tell Progress During Dailies](app:features/dailiesProgress); it is off by default. After each task she says in one line whether it worked and what comes next. She does so over a full-screen Endfield too, as a subtitle at the top of the screen. Each line uses the AI Chat model once; with no model available she uses set sentences. She stays silent during Do Not Disturb, a meeting, a dance or a card game, while hidden, and while you have something else in full screen. When she is already speaking, the task waits for her next line.

It starts only when you press “Start” or ask. It cannot be scheduled.

## What she or the settings may say

| You see or hear | What to do |
| --- | --- |
| Not a single task began | It probably did not find the game. Check that the game or its emulator is open, and that the right place is chosen under where the game runs |
| The configuration or list is gone | It was renamed or deleted; choose again in the settings. She does not run another one instead |
| MaaEnd is already open | Close MaaEnd and start again. She does not take over one that is already open |
| She lost touch with MaaEnd and cannot tell whether it has stopped | Have a look at MaaEnd |
| She was restarted and lost track | The background service of this app restarted during the run, and MaaEnd may still be going. She does not run it again by herself; have a look at MaaEnd |
| maa-cli was not found | Install it as above, or choose its program file in the settings |
| There is no MaaCore yet | Run `maa install` once |
| maa-cli refuses the list | The list or the connection has a mistake. For a list of your own, `maa run <list> --dry-run` says why; it does not connect to the game |
| There is nothing to do now | Your list has conditions, and no task meets them today |
| She stopped it when she closed last time | Quitting this app stops maa-cli. To go on, start again |

## Good to know

- **Windows asks for administrator rights**: MaaEnd runs as administrator, so it begins only after you click “Yes”. When the game is not open yet, its launcher may ask once more, and that is yours to click too. After about two minutes without an answer Windows takes it as “No”: MaaEnd still opens but cannot control the game. Then have her stop, close MaaEnd and start again.
- **You cannot click her during a run of Endfield**: from start to end, clicks go through her and her desktop panels; on Windows, screenshots and recordings leave her out too. So she does not get in the way of MaaEnd, even when she stands over the game. You still see her, and all this ends with the run.
- **MaaEnd may use your mouse and keyboard**: that depends on the control method you chose in MaaEnd.
- **Turning this feature off, or quitting the app**: a maa-cli that is running stops. MaaEnd is a window of your own and goes on, only she no longer follows it; stop it in MaaEnd. The game is not closed.

## What she reads

The names of configurations, lists and tasks in the two tools, and how each task ended; when you ask about the setup or want it changed, also what the tasks do, which are on and their options. Configurations and logs can hold a phone number for switching accounts; it is not given to the model or written to a log. What she reads goes to the model you use, with your chat. While you do not talk about dailies, none of this enters the conversation. The standard dailies and the connection address the app writes stay on this computer.
