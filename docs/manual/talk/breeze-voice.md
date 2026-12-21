---
id: breeze-voice
group: talk
title: Breeze 语音：模型、声线和情绪
order: 3
plugin: voice
target: {"page":"features","item":"voiceProvider"}
related: voice, no-voice
---

**做什么**：她默认用 Breeze 说话，在你的电脑上合成，不需要联网。想换成 GPT-SoVITS 或自己的语音服务，到[功能 › 语音](app:features/voiceProvider)改。

**第一次用 Breeze**：它需要一个语音模型，应用不自带，也不会自己下载。到[功能 › 语音](app:features/voiceProvider)点下载（默认的模型约 3.6 GB），下完会检查文件是否完整，不完整就删掉并提示下载失败；Hugging Face 连不上时默认改用镜像。也可以导入你自己的 `.gguf` 文件。模型要占内存：默认的模型在 Mac 上约 3.8 GB 内存，在 Windows 上约 4.7 GB 显存，同一处每个模型旁都写着估计值。没有模型时她只显示文字。

**她的声线**：Breeze 照一段参考音频学她的声音。角色包自带的可以直接用；想换，到[角色 › 语音](app:character/voice)的「声线」里选另一段，或上传自己的：一段 2 到 30 秒、说话清楚的 WAV，再填上它说的原话，要和音频一字不差。你上传的保存在你的角色库里，角色包更新后还在。角色没有任何参考音频时她只显示文字。

**情绪强度**：她带着情绪说话时，情绪强度决定情绪有多明显，在[角色 › 语音](app:character/voice)的「声线」里调，每个角色各自保存。平静的句子不受它影响。

**日语声线**：Breeze 只会说中文和英文。声线是日语的角色在 Breeze 下只显示文字，要听就在[功能 › 语音](app:features/voiceProvider)换成 GPT-SoVITS。

**句中声音**：用 Breeze 时她偶尔会在台词里带上笑、叹气、咳嗽、清嗓子的声音。你看到的文字里没有它们。不想听到，就关掉[功能 › 语音 › 句中声音](app:features/voiceInlineSounds)，下一句起生效。
