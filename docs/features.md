# 功能一览

应用有 15 项功能，每项在「功能」页有自己的开关。默认只开着 AI 对话、语音和舞蹈；关着的功能不会在后台运行，也不花模型的钱。

「模型账号」指你在「设置 › AI 引擎」里连好的那一个，可以是服务商的 API Key、ChatGPT 订阅，也可以是你电脑上的 Ollama，见[本地模型与外部内核快速接入](guides/local-models.md)。

| 功能 | 做什么 | 需要什么 | 默认 |
| --- | --- | --- | --- |
| [AI 对话](manual/talk/ai-chat.md) | 和她聊天，她会记住你的偏好和约定，也会主动搭话 | 模型账号 | 开 |
| [语音](manual/talk/voice.md) | 她把回答说出来，嘴型对得上；你也可以按住快捷键对她说话 | 下载一个语音模型（默认的约 3.6 GB），在你的电脑上运行；对她说话要麦克风权限 | 开（较慢的电脑第一次启动时会关掉） |
| [舞蹈](manual/character/mmd.md) | 导入 MMD 舞蹈，她在桌面上配着音乐跳 | 有 3D 画面的角色包和舞蹈文件 | 开 |
| [和角色打牌](manual/her/card-game.md) | 在桌面上摆开牌桌，和她玩 21 点 | 不需要账号 | 关 |
| [屏幕识读](manual/sense/screen-reading.md) | 你按快捷键时她读最前面的窗口并回答，也能读选中的文字，还能在屏幕上画框指给你看 | 模型账号；辅助功能权限，看截图还要屏幕录制权限 | 关 |
| [实时桌面协作](manual/sense/screen-live.md) | 她连续看着你共享的屏幕，边看边讲解、指路或替你操作 | OpenAI API Key，单独计费，用量较高；屏幕录制权限 | 关 |
| [屏幕感知](manual/sense/screen-awareness.md) | 她知道你正在用哪个窗口、忙什么，挑合适的时候开口 | 辅助功能和屏幕录制权限 | 关 |
| [每日简报](manual/sense/daily-brief.md) | 把你一天做过的事写成日报，也可以写周报 | 先打开屏幕感知；模型账号 | 关 |
| [派发任务与定时任务](manual/tasks/dispatch-tasks.md) | 整理文件、写报告这类花时间的事交给她在后台做，也可以定时做 | 先打开 AI 对话或外部内核接入；模型账号；至少授权一个文件夹 | 关 |
| [电脑操作](manual/tasks/computer-use.md) | 在你允许的窗口里替你点击和输入，你一动鼠标她就停 | 先打开 AI 对话、外部内核接入或实时桌面协作；辅助功能和屏幕录制权限；用量较高 | 关 |
| [外部内核接入](manual/tasks/other-kernels.md) | 改用你电脑上的 Claude Code、Codex 或其他兼容的智能体来回答和做事 | 装好并登录对应的程序，用它自己的账号和额度 | 关 |
| [智能体会话](manual/sense/coding-sessions.md) | 跟进你交给 Claude Code 和 Codex 的任务，Claude Code 等你批准时在桌面上提醒 | 电脑上在用 Claude Code 或 Codex；不花模型的钱 | 关 |
| [外部智能体接入](manual/tasks/external-agents.md) | 让你电脑上的其他智能体程序来找她对话 | 先打开 AI 对话或外部内核接入；模型账号 | 关 |
| [动作生成](manual/character/motion-generation.md) | 写一句话，为她生成新动作 | 你自己搭的动作生成服务，一般要有独立显卡的电脑 | 关 |
| [视频动捕](manual/character/motion-capture.md) | 从一段人物视频里提取动作，让她照着做 | 动捕服务，可以在本机运行，也可以连到有显卡的电脑 | 关 |

改了开关以后，后台服务大约 2 秒后自己重启，新的设置就生效了。
