---
id: motion-generation
group: character
title: 动作生成
order: 5
plugin: motion_generation
target: {"page":"features","item":"plugins.motion_generation"}
related: look-and-motion, motion-capture
---

**做什么**：用一句文字描述，为角色生成新的动作，比如「开心地挥手，再转一圈」。开关在[功能 › 动作生成](app:features/plugins.motion_generation)，默认关着。

**要准备什么**：它只调用你自己搭好的动作生成服务，这种服务一般跑在有独立显卡的电脑上。服务地址和令牌在[功能 › 动作生成](app:features/svc_motion)里填。

**开了会怎样**：在[角色 › 动作](app:character/motion)的「生成」页签写下描述，就能试播生成的动作。关着时这里只有一个「前往开启」按钮；改了开关，后台服务会自己重启，等几秒生效。
