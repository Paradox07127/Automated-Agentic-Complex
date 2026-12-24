---
id: no-voice
group: trouble
title: 她不说话或没声音
order: 2
target: {"page":"features","item":"tts"}
related: voice, breeze-voice, model-offline, copy-diagnostics
---

先分清是哪一种，再往下看：

- **连文字都没有**：是模型的问题，看[模型连不上](model-offline.md)。
- **有文字，没声音**：看下面这一节。
- **她听不见你说话**：看最后一节。

## 有文字，没声音

她有一句没念出来时，身边会出现一张红色卡片，写着原因。它一直留着，直到你关掉，或她又能出声（至少留半分钟，让你看清）。关掉以后，要等语音恢复过一次，或你换了语音引擎，再出错才会提示。

1. 打开[功能 › 语音](app:features/plugins.voice)，看「语音」和[角色语音输出](app:features/mute)都开着，[语音音量](app:features/voice_volume)不是 0。电脑较慢时，应用第一次启动会自动关掉「角色语音输出」。
2. 看[语音状态](app:features/tts)写着什么，照下面的表做。
3. 到[角色 › 语音](app:character/voice)，在「语音记录」点「试听」。听得到，就说明语音没问题。
4. 试听听得到、她在桌面上说话听不到，看[声音输出设备](app:features/soundOutput)选对了没有。

| 语音状态写着 | 怎么办 |
| --- | --- |
| 尚未安装 Breeze 语音模型 | 点「下载」，约 3.6 GB |
| 当前角色缺少参考音频 | 用 Breeze 时，在[角色 › 语音](app:character/voice)的「声线」里上传一段；用 GPT-SoVITS 时，角色包里没有就不能用，换回 Breeze |
| Breeze 暂不支持当前语言 | 声线是日语的，把[语音接口](app:features/voiceProvider)换成 GPT-SoVITS |
| 服务暂不可用、连接断开或响应超时 | 你自己部署的服务没开。检查它，再点「重新连接」 |

**写着正常，过一会儿又失败**：多半是内存或显存不够，应用没有专门的提示。打开[语音模型](app:features/voiceModelSource)，在列表上方找到「精简」那一行，点「下载」，下好后点「使用」；或关掉占显存的程序。

## 有时候有，有时候没有

这些情况下只有文字，是正常的：

- 她被隐藏时，主动说的话和提醒不出声。你问她，她照样出声。
- 开着免打扰，或你在开会、共享屏幕时，问候、点她的反应、提醒和任务结果不出声。
- 你全屏看视频或玩游戏时，提醒和任务结果不念出来。
- 你在打字时，她自己想说的话只出文字。
- 很久没说话后的第一句，要先载入模型，会慢一些。

只有某个角色声音偏小，在[角色 › 语音](app:character/voice)的「声线」里调「响度补偿」。

## 她听不见你说话

1. Mac 要 macOS 26 或更新。
2. 在[系统权限](app:settings/privacy/perms)里看麦克风给了没有。Mac 用右 Option 说话还要「输入监控」。
3. 在[麦克风](app:features/micDevice)里看选的设备对不对。
4. 按住 {key:hk_ptt} 超过半秒，看到「正在录音」再开口。

写着「未识别到有效语音内容」时，是录到了但没听清，靠近麦克风再试。

还不行就[复制诊断信息](copy-diagnostics.md)，更多说明见[排障 › 声音](../../troubleshooting.md#声音)。
