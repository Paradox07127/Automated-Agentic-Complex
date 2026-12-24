---
id: notice-zero-deploy
tag: GUIDE
date: 2026-12-20
title: 80% 的功能不用自己部署
titleEn: 80% of the features need no server
banner: 不用搭服务器，装好就能玩
bannerEn: No server to set up
---

日常对话、本机 Breeze 语音、角色换装、桌面互动、MMD 跳舞、21 点打牌、屏幕识读都不需要自己搭服务器。

需要自己部署服务的功能（文字生成动作、高精度视频动捕、自建 GPT-SoVITS 声线）是给愿意动手折腾的人准备的，对电脑配置也有要求，**不开它们，别的功能照常用**。

- **打开就能用**：桌面触碰和窗边互动、切换角色与外观、[舞蹈](app:character/mmd)、[和她打牌](app:features/plugins.card_game)。
- **只要一个模型账号，或者电脑上的 Ollama**：AI 对话、记忆、屏幕识读和指着教、派发任务、每日简报。在[设置 › AI 引擎](app:settings/kernel)里连上。
- **本机语音**：默认用内置的 Breeze，在[功能 › 语音](app:features/voiceProvider)下载一次（约 3.6 GB）或导入本地的 `.gguf` 就能出声。

部署指南：[本地模型与外部 AI 引擎快速接入](../guides/local-models.md)

<!-- en -->

Chat, the built-in Breeze voice, outfits, window play on the desktop, MMD dances, the card game and Read My Screen all work without a server of your own.

Features that need a service you set up yourself (motions from text, high-accuracy motion capture, your own GPT-SoVITS voices) are for people who like to tinker, and they ask more of your hardware. **Leave them off and everything else works as usual.**

- **Works right away**: touching her on the desktop and window play, switching Operators and outfits, [Dance](app:character/mmd), the [card game](app:features/plugins.card_game).
- **One model account, or Ollama on your computer**: AI Chat, memory, Read My Screen and pointing things out, Assign Task, the Daily Report. Connect it in [Settings › AI Engine](app:settings/kernel).
- **Local voice**: Breeze is built in. Download its model once (about 3.6 GB) or import your own `.gguf` in [Features › Voice](app:features/voiceProvider).

Setup guide: [Local Models & External AI Engine Quick Setup](../guides/local-models.en.md)
