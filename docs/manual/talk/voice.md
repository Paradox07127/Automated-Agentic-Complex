---
id: voice
group: talk
title: 语音：听她说、对她说
order: 2
plugin: voice
target: {"page":"features","item":"plugins.voice"}
tour: teach-voice
related: breeze-voice, ai-chat, reply-language, no-voice
---

**做什么**：让角色用语音说出回复，并支持按住或点按快捷键对她说话。开关在[功能 › 语音](app:features/plugins.voice)，默认开着（性能较慢的机器首次启动会自动关闭，可随时手动开启）。

**对她说**：按住 {key:hk_ptt} 说话，松开就发出去；也可以在[功能 › 语音](app:features/hk_talk)里给「点按语音输入」（{key:hk_talk}）设一个快捷键，按一下开始、停顿自动发送或再按发送（Esc 取消）；鼠标悬停角色 0.3 秒浮出的「说话」键同样支持按住或短按切换。第一次用时系统会请你允许麦克风；她正在说话时你一开口，她会先停下来听你说。用哪个麦克风在[功能 › 语音 › 麦克风](app:features/micDevice)选，默认跟随系统；选的麦克风没接上时改用系统默认的。

**听她说**：角色的语音由[功能 › 语音](app:features/voiceProvider)里选的接口合成，所有角色共用，支持 **Breeze**（默认，含应用内置与外部服务）、**GPT-SoVITS 接口**（含应用内置与外部服务）、**OpenAI 兼容接口**与 **口型同步接口**（自建 WebSocket 服务）。音量在[功能 › 语音 › 语音音量](app:features/voice_volume)调；只想看文字，就关掉[功能 › 语音 › 角色语音输出](app:features/mute)。

关掉「语音」后只显示文字。改了开关或切换语音引擎要重启后台服务才生效。
