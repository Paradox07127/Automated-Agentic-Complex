---
id: no-voice
group: trouble
title: 她不说话或没声音
order: 2
target: {"page":"features","item":"tts"}
related: voice, ai-chat, copy-diagnostics
---

**她完全不回复**：先看[功能 › AI 对话](app:features/plugins.light_ai)是否开着，再看模型能不能连上（见[模型连不上](model-offline.md)）。

**有文字没声音**：

1. 到[功能 › 语音](app:features/plugins.voice)，确认开关开着、[角色语音输出](app:features/mute)开着、[语音音量](app:features/voice_volume)不是 0。
2. 在[功能 › 语音](app:features/tts)点「测试」，看语音服务能否连上；没连上时这里会写明原因。用 Breeze 时，在[功能 › 语音](app:features/voiceProvider)看语音模型下好了没有；没下好、下载失败或内存不够，她都只能显示文字。只有某个角色没声音，看她有没有参考音频，声线是不是日语（Breeze 不会说日语）。
3. 只有某个角色偏轻，到[角色 › 语音](app:character/voice)的「声线」调她的响度补偿。

还不行就复制诊断信息，再看[排障 › 声音](../../troubleshooting.md#声音)。
