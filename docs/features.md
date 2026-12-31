# 功能一览

应用有 16 项功能，每项在「功能」页有自己的开关。默认只开着 AI 对话、语音、舞蹈和打牌；关着的功能不会在后台运行，也不花模型的钱。

「模型账号」指你在「设置 › AI 引擎」里连好的那一个，可以是服务商的 API Key、ChatGPT 订阅，也可以是你电脑上的 Ollama，见[本地模型与外部 AI 引擎快速接入](guides/local-models.md)。

表里的辅助功能和屏幕录制权限只在 macOS 上要给。

| 功能 | 做什么 | 需要什么 | 默认 |
| --- | --- | --- | --- |
| [AI 对话](manual/talk/ai-chat.md) | 和她聊天，她会记住你的偏好和约定，也会主动搭话 | 模型账号 | 开 |
| [语音](manual/talk/voice.md) | 她把回答说出来，嘴型对得上；你也可以按住快捷键对她说话 | 下载一个语音模型（默认的约 3.6 GB），在你的电脑上运行；对她说话要麦克风权限 | 开（较慢的电脑第一次启动时会关掉她的声音） |
| [舞蹈](manual/character/mmd.md) | 导入 MMD 舞蹈，她在桌面上配着音乐跳 | 有 3D 画面的角色包和舞蹈文件 | 开 |
| [和角色打牌](manual/her/card-game.md) | 在桌面上摆开牌桌，和她玩 21 点或斗地主 | 不需要账号；第一次要下载牌桌素材 | 开 |
| [屏幕识读](manual/sense/screen-reading.md) | 你按快捷键时她读最前面的窗口并回答，也能读选中的文字，还能在屏幕上画框指给你看 | 先打开 AI 对话；模型账号；辅助功能权限，看截图还要屏幕录制权限 | 关 |
| [实时桌面协作](manual/sense/screen-live.md) | 你发起一次协作，她看着你的屏幕讲解、指路或替你操作，直到你结束 | Claude 或 ChatGPT 账号、OpenAI API Key，或能看图片的对话模型，有一样就行，用量较高；屏幕录制和辅助功能权限；要她动手，还要打开电脑操作 | 关 |
| [一起看](manual/sense/watch-together.md) | 你选一个游戏或视频窗口，她陪你看：看得懂画面和字幕，用表情反应，最精彩处说一句，随时能问她 | 先打开 AI 对话；看画面要屏幕录制权限 | 关 |
| [屏幕感知](manual/sense/screen-awareness.md) | 她知道你正在用哪个窗口、忙什么，挑合适的时候开口 | 辅助功能和屏幕录制权限 | 关 |
| [每日简报](manual/sense/daily-brief.md) | 每天、每周各写一份简报，告诉你做了什么、下一步可以做什么 | 模型账号；打开屏幕感知后多出电脑和应用使用时长 | 关 |
| [派发任务与定时任务](manual/tasks/dispatch-tasks.md) | 整理文件、写报告这类花时间的事交给她在后台做，也可以定时做 | 先打开 AI 对话；模型账号；想让她读你的文件，要先把文件给她 | 关 |
| [电脑操作](manual/tasks/computer-use.md) | 你在对话里开口后，她在应用窗口里替你点击和输入，你一动鼠标她就停。打开就算同意，不会每次再问 | 先打开 AI 对话或实时桌面协作；辅助功能和屏幕录制权限；用量较高 | 关 |
| [游戏日常](manual/tasks/game-dailies.md) | 按「开始」或说一声，她用你自己装的工具做每日任务，告诉你进度和结果，也能按你说的改做哪些、怎么做：《明日方舟：终末地》用 MaaEnd，《明日方舟》用 maa-cli。终末地的用户协议禁止这类工具，明日方舟的我们没有核对过，账号可能被永久封禁；明日方舟还没有在真实游戏里验证过 | 先打开 AI 对话；自己装好并配好 MaaEnd 或 maa-cli | 关 |
| [智能体会话](manual/sense/coding-sessions.md) | 你在终端里用 Claude Code 或 Codex 时，出错了、在等你，她会告诉你；Claude Code 的请求可以在桌面上批准 | 电脑上在用 Claude Code 或 Codex；不花模型的钱 | 关 |
| [外部智能体接入](manual/tasks/external-agents.md) | 让你电脑上的其他智能体找她说话、请她提醒你，也能查到她的记忆和你用过的应用；你的聊天机器人能借她的身体和声音跟你对话 | 先打开 AI 对话；模型账号 | 关 |
| [动作生成](manual/character/motion-generation.md) | 写一句话，为她生成新动作 | 安装动作组件；Mac 要 Apple 芯片，Windows 要 NVIDIA 显卡 | 关 |
| [视频动捕](manual/character/motion-capture.md) | 你播放视频，桌面上的她跟着里面的人动；也可以从一段视频里提取动作来看 | 动捕组件，在设置里点一下安装（Windows 要 NVIDIA 显卡），或你自己部署的动捕服务；实时跟跳要屏幕录制权限 | 关 |

「舞蹈」「和角色打牌」「游戏日常」「电脑操作」「屏幕识读」「实时桌面协作」「一起看」「视频动捕」「动作生成」「外部智能体接入」「每日简报」「智能体会话」「派发任务与定时任务」的开关马上生效，不用重启。只有「和角色打牌」第一次开启时要先下载牌桌素材，装好后她离开桌面几秒再回来，后台服务不重启。其他开关改了以后，后台服务自己重启，约几秒；有任务、智能体会话、桌面协作或游戏日常在进行，或者她正在回复时，会等它们结束再重启，页面底部写着在等什么，点「现在就重启」可以不等。重启打断的下载会自己接着下。关掉「屏幕感知」时不等，马上重启，读取和发送也就停了。关掉「派发任务与定时任务」时，正在做的任务暂停，下次打开时接着做；关掉「智能体会话」时，还没批的请求按拒绝答复。

## 不用开关的部分

这些一直都在，不用打开什么。

| 想做什么 | 看这里 |
| --- | --- |
| 拖动她、点她、摸头，把文件拖给她 | [拖动她、调大小](manual/her/move.md)、[点她、摸头和其他触碰](manual/her/touch.md)、[把文件、文字或链接拖给她](manual/her/drop-file.md) |
| 看懂她身边的气泡和图标，用快捷轮盘 | [她身边的气泡和图标](manual/her/bubble.md)、[快捷轮盘](manual/her/wheel.md) |
| 知道她平时会做什么，怎么和窗口互动 | [她平时会做什么](manual/her/behavior.md)、[和窗口互动](manual/look/window-play.md) |
| 换角色、换衣服、装外观模组 | [切换角色](manual/character/switch-character.md)、[外观和外观模组](manual/character/look-and-motion.md) |
| 挑动作，导入动作文件，改动作怎么接 | [动作和表情](manual/character/motions.md)、[动作编排](manual/character/motion-graph.md) |
| 改她的性格和说话方式 | [总览、设定和语音面板](manual/character/profile.md) |
| 调画质、镜头，给她拍照 | [画质、帧率、画面效果和天气](manual/look/picture.md)、[全身、半身和拍照](manual/look/camera.md) |
| 设提醒、陪你专注、看她记住了什么 | [提醒](manual/talk/reminders.md)、[陪你专注](manual/talk/focus.md)、[记忆](manual/talk/memory.md) |
| 新建或导入插件，多几个一键的问法 | [自定义插件](manual/tasks/plugins.md) |
| 免打扰，选通知怎么送达 | [通知送达和免打扰](manual/basics/notifications.md) |
| 管隐私和本地数据 | [排除名单与脱敏](manual/privacy/filters.md)、[本地数据](manual/privacy/local-data.md) |

全部文章见[用户手册](manual/README.md)。
