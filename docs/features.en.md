# Features

The app has 16 features, each with its own switch on the Features page. Only AI Chat, Voice, Dance and Cards are on by default. A feature that is off does not run in the background and costs nothing.

"Model account" means the one you connect in Settings › AI Engine: an API Key from a provider, a ChatGPT subscription, or Ollama on your own computer. See [local models and external AI engines](guides/local-models.en.md).

The Accessibility and Screen Recording permissions in the table are needed on macOS only.

| Feature | What it does | What it needs | Default |
| --- | --- | --- | --- |
| [AI Chat](manual/talk/ai-chat.en.md) | Chat with her; she remembers your preferences and plans, and sometimes speaks up first | A model account | On |
| [Voice](manual/talk/voice.en.md) | She speaks her replies with matching lip movement, and you can hold a shortcut to talk to her | A voice model to download (the default one is about 3.6 GB) that runs on your computer; microphone permission to talk to her | On (on slower computers the first launch turns her sound off) |
| [Dance](manual/character/mmd.en.md) | Import an MMD dance and she performs it on your desktop with music | An Operator Pack with a 3D model, and the dance files | On |
| [Cards with the Operator](manual/her/card-game.en.md) | Sets up a card table on your desktop for a game of twenty-one or Dou Dizhu with her | No account; the card table art downloads the first time | On |
| [Read My Screen](manual/sense/screen-reading.en.md) | When you press a shortcut, she reads the frontmost window and answers; she can also read the text you select, and draw boxes on the screen to show you where things are | AI Chat turned on; a model account; Accessibility permission, plus Screen Recording to see screenshots | Off |
| [Live Desktop Collaboration](manual/sense/screen-live.en.md) | Start a session and she explains, guides, or acts while looking at your screen, until you end it | A Claude or ChatGPT account, an OpenAI API key, or a chat model that can view images, with heavy usage; Screen Recording and Accessibility permissions; Computer Control turned on if she is to act | Off |
| [Watch Together](manual/sense/watch-together.en.md) | Pick a game or video window and she watches it with you: she follows the picture and subtitles, reacts with her face, says a word at the best moments and answers your questions | AI Chat turned on; Screen Recording permission to see the picture | Off |
| [Screen Awareness](manual/sense/screen-awareness.en.md) | She knows which window you are using and what you are busy with, and picks a good moment to talk | Accessibility and Screen Recording permissions | Off |
| [Daily Report](manual/sense/daily-brief.en.md) | Writes a report every day and every week: what you did and what you could do next | A model account; Screen Awareness adds computer and app time | Off |
| [Tasks & Schedules](manual/tasks/dispatch-tasks.en.md) | Give her longer work such as sorting files or writing a report, to do in the background or on a schedule | AI Chat turned on; a model account; to let her read your files, give them to her first | Off |
| [Computer Control](manual/tasks/computer-use.en.md) | When you ask in chat, she clicks and types for you in app windows, and stops as soon as you move the mouse. Turning it on is your consent; she does not ask each time | AI Chat or Live Desktop Collaboration turned on; Accessibility and Screen Recording permissions; heavy usage | Off |
| [Game Dailies](manual/tasks/game-dailies.en.md) | When you press “Start” or ask, she does your daily tasks with tools you installed yourself and tells you the progress and the result; she can also change what is done and how when you ask: MaaEnd for Arknights: Endfield, maa-cli for Arknights. The terms of Endfield forbid such tools, we have not checked those of Arknights, and your account may be banned for good; Arknights has not been tried with the real game yet | AI Chat turned on; MaaEnd or maa-cli, which you install and set up yourself | Off |
| [Agent Sessions](manual/sense/coding-sessions.en.md) | While you use Claude Code or Codex in a terminal, she tells you when one fails or waits for you, and you can approve Claude Code's requests on the desktop | Claude Code or Codex in use on your computer; no model cost | Off |
| [External Agent Access](manual/tasks/external-agents.en.md) | Lets other agents on your computer talk to her and ask her to remind you; they can also look up her memories and the apps you used. Your own chatbot can talk with you through her body and voice | AI Chat turned on; a model account | Off |
| [Motion Generation](manual/character/motion-generation.en.md) | Write one sentence and get a new motion for her | Install the motion generation component; a Mac needs Apple silicon, a Windows PC an NVIDIA graphics card | Off |
| [Video Motion Capture](manual/character/motion-capture.en.md) | Play a video and she moves along with the person in it on your desktop, or take the motion from a video file and preview it | The motion capture component, installed with one click in Settings (Windows needs an NVIDIA GPU), or a motion capture service you deploy yourself; Screen Recording permission to follow live | Off |

The switches of Dance, Cards with the Operator, Game Dailies, Computer Control, Read My Screen, Live Desktop Collaboration, Watch Together, Video Motion Capture, Motion Generation, External Agent Access, Daily Report, Agent Sessions and Tasks & Schedules take effect at once, with no restart. The one exception: the first time you turn on Cards with the Operator, the card table art is downloaded, and once it is there she leaves the desktop for a few seconds; the background service does not restart. After any other switch the background service restarts by itself, which takes a few seconds. While a task, an agent session, a live collaboration or the game dailies run, or she is replying, it waits for that to finish: the bottom of the page says what it waits for, and “Restart Now” does not wait. A download the restart cuts off goes on by itself. Turning off Screen Awareness does not wait: the restart comes at once and ends the reading and sending. When you turn off Tasks & Schedules, running tasks pause and go on when you turn it on again; when you turn off Agent Sessions, requests still waiting for approval are denied.

## Always there

These need no switch.

| What you want to do | Where to read |
| --- | --- |
| Drag her, click her, pat her head, give her a file | [Moving and resizing her](manual/her/move.en.md), [touching her](manual/her/touch.en.md), [dropping files on her](manual/her/drop-file.en.md) |
| Read the bubbles and icons beside her, use the Quick Wheel | [Bubbles and icons](manual/her/bubble.en.md), [the Quick Wheel](manual/her/wheel.en.md) |
| Know what she does by herself and with your windows | [What she does](manual/her/behavior.en.md), [playing with windows](manual/look/window-play.en.md) |
| Change the Operator, her outfit, or add an outfit mod | [Switching Operators](manual/character/switch-character.en.md), [outfits and mods](manual/character/look-and-motion.en.md) |
| Pick motions, import motion files, change how motions connect | [Motions and expressions](manual/character/motions.en.md), [arranging motions](manual/character/motion-graph.en.md) |
| Change her personality and how she speaks | [Her profile and voice](manual/character/profile.en.md) |
| Set picture quality and the camera, take a photo of her | [Picture quality](manual/look/picture.en.md), [camera and photos](manual/look/camera.en.md) |
| Set reminders, focus together, see what she remembers | [Reminders](manual/talk/reminders.en.md), [focus](manual/talk/focus.en.md), [memory](manual/talk/memory.en.md) |
| Make or import plug-ins for one-press questions | [Your own plug-ins](manual/tasks/plugins.en.md) |
| Turn on Do Not Disturb, choose how you are notified | [Notifications](manual/basics/notifications.en.md) |
| Look after your privacy and local data | [Exclusion list and redaction](manual/privacy/filters.en.md), [local data](manual/privacy/local-data.en.md) |

All pages are listed in the [user manual](manual/README.en.md).
