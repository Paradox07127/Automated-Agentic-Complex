# Features

The app has 15 features, each with its own switch on the Features page, except External AI Engines, which is switched by picking an engine in Settings › AI Engine. Only AI Chat, Voice, and Dance are on by default. A feature that is off does not run in the background and costs nothing.

"Model account" means the one you connect in Settings › AI Engine: an API key from a provider, a ChatGPT subscription, or Ollama on your own computer. See [local models and external engines](guides/local-models.en.md). The pages linked in the table are in Chinese.

| Feature | What it does | What it needs | Default |
| --- | --- | --- | --- |
| [AI Chat](manual/talk/ai-chat.md) | Chat with her; she remembers your preferences and plans, and sometimes speaks up first | A model account | On |
| [Voice](manual/talk/voice.md) | She speaks her replies with matching lip movement, and you can hold a shortcut to talk to her | A voice model to download (the default one is about 3.6 GB) that runs on your computer; microphone permission to talk to her | On (on slower computers the first launch turns her sound off) |
| [Dance](manual/character/mmd.md) | Import an MMD dance and she performs it on your desktop with music | A character pack with a 3D model, and the dance files | On |
| [Cards with the Character](manual/her/card-game.md) | Sets up a card table on your desktop for a game of twenty-one with her | No account | Off |
| [Read My Screen](manual/sense/screen-reading.md) | When you press a shortcut, she looks at your screen or the selected text, and can draw boxes on the screen to show you where things are | A model account; Accessibility permission, plus Screen Recording to see screenshots | Off |
| [Live Desktop Collaboration](manual/sense/screen-live.md) | Start a session and she explains, guides, or acts while looking at your screen, until you end it | An OpenAI API key, billed separately, with heavy usage; Screen Recording and Accessibility permissions; Computer Control turned on if she is to act | Off |
| [Screen Awareness](manual/sense/screen-awareness.md) | She knows which window you are using and what you are busy with, and picks a good moment to talk | Accessibility and Screen Recording permissions | Off |
| [Daily Report](manual/sense/daily-brief.md) | Writes a report every day and every week: what you did and what you could do next | A model account; Screen Awareness adds computer and app time | Off |
| [Tasks & Schedules](manual/tasks/dispatch-tasks.md) | Give her longer work such as sorting files or writing a report, to do in the background or on a schedule | AI Chat or External AI Engines turned on; a model account; to let her read your files, give them to her first | Off |
| [Computer Control](manual/tasks/computer-use.md) | When you ask in chat, she clicks and types for you in app windows, and stops as soon as you move the mouse. Turning it on is your consent; she does not ask each time | AI Chat, External AI Engines, or Live Desktop Collaboration turned on; Accessibility and Screen Recording permissions; heavy usage | Off |
| [External AI Engines](manual/tasks/other-kernels.md) | Claude Code, Codex, or another compatible agent on your computer answers and does the work instead | That program installed and signed in; it uses its own account and quota | Off |
| [Agent Sessions](manual/sense/coding-sessions.md) | While you use Claude Code or Codex in a terminal, she tells you when one fails or waits for you, and you can approve Claude Code's requests on the desktop | Claude Code or Codex in use on your computer; no model cost | Off |
| [External Agent Access](manual/tasks/external-agents.md) | Lets other agents on your computer talk to her and ask her to remind you; they can also look up her memories and the apps you used | AI Chat or External AI Engines turned on; a model account | Off |
| [Motion Generation](manual/character/motion-generation.md) | Write one sentence and get a new motion for her | A motion generation service you host, usually on a computer with a dedicated GPU | Off |
| [Video Motion Capture](manual/character/motion-capture.md) | Play a video and she moves along with the person in it on your desktop, or take the motion from a video file and preview it | The motion capture component, installed with one click in Settings (Windows needs an NVIDIA GPU), or a motion capture service you deploy yourself; Screen Recording permission to follow live | Off |

After you change a switch, the background service restarts by itself and applies it. While a download, a task or a coding session runs, or she is replying, it waits for that to finish: the bottom of the page says what it waits for, and “Restart Now” does not wait. The “Dance” switch needs no restart and takes effect at once. Turning off screen awareness, the daily brief or external agent access does not wait: the restart comes at once and ends the reading and sending.

## Always there

These need no switch. The linked pages are in Chinese.

| What you want to do | Where to read |
| --- | --- |
| Drag her, click her, pat her head, give her a file | [Moving and resizing her](manual/her/move.md), [touching her](manual/her/touch.md), [dropping files on her](manual/her/drop-file.md) |
| Read the bubbles and icons beside her, use the quick wheel | [Bubbles and icons](manual/her/bubble.md), [the quick wheel](manual/her/wheel.md) |
| Know what she does by herself and with your windows | [What she does](manual/her/behavior.md), [playing with windows](manual/look/window-play.md) |
| Change the character, her outfit, or add an outfit mod | [Switching characters](manual/character/switch-character.md), [outfits and mods](manual/character/look-and-motion.md) |
| Pick motions, import motion files, change how motions connect | [Motions and expressions](manual/character/motions.md), [arranging motions](manual/character/motion-graph.md) |
| Change her personality, what she calls you, and how she speaks | [Her profile and voice](manual/character/profile.md) |
| Set picture quality and the camera, take a photo of her | [Picture quality](manual/look/picture.md), [camera and photos](manual/look/camera.md) |
| Set reminders, focus together, see what she remembers | [Reminders](manual/talk/reminders.md), [focus](manual/talk/focus.md), [memory](manual/talk/memory.md) |
| Make or import plug-ins for one-press questions | [Your own plug-ins](manual/tasks/plugins.md) |
| Turn on Do Not Disturb, choose how you are notified | [Notifications](manual/basics/notifications.md) |
| Look after your privacy and local data | [Exclusions and masking](manual/privacy/filters.md), [local data](manual/privacy/local-data.md) |

All pages are listed in the [user manual](manual/README.en.md).
