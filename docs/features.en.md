# Features

The app has 15 features, each with its own switch on the Features page. Only AI Chat, Voice, and Dance are on by default. A feature that is off does not run in the background and costs nothing.

"Model account" means the one you connect in Settings › AI Engine: an API key from a provider, a ChatGPT subscription, or Ollama on your own computer. See [local models and external engines](guides/local-models.en.md). The pages linked in the table are in Chinese.

| Feature | What it does | What it needs | Default |
| --- | --- | --- | --- |
| [AI Chat](manual/talk/ai-chat.md) | Chat with her; she remembers your preferences and plans, and sometimes speaks up first | A model account | On |
| [Voice](manual/talk/voice.md) | She speaks her replies with matching lip movement, and you can hold a shortcut to talk to her | A voice model to download (the default one is about 3.6 GB) that runs on your computer; microphone permission to talk to her | On (turned off at first launch on slower computers) |
| [Dance](manual/character/mmd.md) | Import an MMD dance and she performs it on your desktop with music | A character pack with a 3D model, and the dance files | On |
| [Cards with the Character](manual/her/card-game.md) | Sets up a card table on your desktop for a game of twenty-one with her | No account | Off |
| [Read My Screen](manual/sense/screen-reading.md) | When you press a shortcut, she looks at your screen or the selected text, and can draw boxes on the screen to show you where things are | A model account; Screen Recording permission, plus Accessibility to point at things | Off |
| [Live Desktop Collaboration](manual/sense/screen-live.md) | She watches the screen you share and explains, guides, or acts as you go | An OpenAI API key, billed separately, with heavy usage; Screen Recording permission | Off |
| [Screen Awareness](manual/sense/screen-awareness.md) | She knows which window you are using and what you are busy with, and picks a good moment to talk | Accessibility and Screen Recording permissions | Off |
| [Daily Report](manual/sense/daily-brief.md) | Writes up what you did each day, and each week if you like | Screen Awareness turned on; a model account | Off |
| [Tasks & Schedules](manual/tasks/dispatch-tasks.md) | Give her longer work such as sorting files or writing a report, to do in the background or on a schedule | AI Chat or External AI Engines turned on; a model account; at least one folder she may use | Off |
| [Computer Control](manual/tasks/computer-use.md) | She clicks and types for you in windows you allow, and stops as soon as you move the mouse | AI Chat, External AI Engines, or Live Desktop Collaboration turned on; Accessibility and Screen Recording permissions; heavy usage | Off |
| [External AI Engines](manual/tasks/other-kernels.md) | Claude Code, Codex, or another compatible agent on your computer answers and does the work instead | That program installed and signed in; it uses its own account and quota | Off |
| [Agent Sessions](manual/sense/coding-sessions.md) | Follows the tasks you gave Claude Code and Codex, and tells you on the desktop when Claude Code waits for your approval | Claude Code or Codex in use on your computer; no model cost | Off |
| [External Agent Access](manual/tasks/external-agents.md) | Lets other agent programs on your computer talk to her | AI Chat or External AI Engines turned on; a model account | Off |
| [Motion Generation](manual/character/motion-generation.md) | Write one sentence and get a new motion for her | A motion generation service you host, usually on a computer with a dedicated GPU | Off |
| [Video Motion Capture](manual/character/motion-capture.md) | Takes the motion from a video of a person and has her follow it | A motion capture service, on your computer or on one with a GPU | Off |

After you change a switch, the background service restarts by itself about 2 seconds later and applies it.
