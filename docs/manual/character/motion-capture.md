---
id: motion-capture
group: character
title: 视频动捕
order: 6
plugin: motion_capture
target: {"page":"features","item":"plugins.motion_capture"}
related: mmd, motion-generation
---

**做什么**：从视频里提取身体、手指和表情动作，套用到当前角色上。开关在[功能 › 视频动捕](app:features/plugins.motion_capture)，默认关着。

**要准备什么**：在[功能 › 视频动捕](app:features/svc_mocap)连上一个动捕服务，可以用本机的快速版，也可以连到远程有显卡的电脑上，精度更高。只有你主动提取视频或开始实时跟跳时才会用到它。实时跟跳会读取你选的窗口或屏幕，排除名单里的应用和无痕窗口也不例外；连的是远程服务时，这些画面会发到那台电脑。

**开了会怎样**：[角色 › 舞蹈](app:character/mmd)里的「视频动捕」可以用了，选一段视频，提取出的动作会调整成角色的风格，直接让她动起来。关着时这里只有一个「前往开启」按钮；改了开关，后台服务会自己重启，等几秒生效。
