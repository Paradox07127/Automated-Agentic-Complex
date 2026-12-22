---
id: touch
group: her
title: 点她、摸头和其他触碰
order: 2
target: {"page":"settings","group":"behavior","item":"beh.touch"}
related: move, quick-input, usage-cap
---

点她、摸她的头，她会有动作，也会说话。

| 你做什么 | 她会怎样 |
| --- | --- |
| 点一下 | 马上有反应，停一会儿再说一句。点头、脸、手和别处，反应不同 |
| 在头顶来回移动鼠标 | 摸头，不用按着。只点一下头顶不算 |
| 连点两下 | 打开[每日简报](app:overview)页 |
| 按住脸颊拖动 | 捏脸，要先打开「捏脸互动」 |
| 右键点 | 打开[快捷轮盘](wheel.md) |
| 停在她身上 | 旁边浮出「对她说点什么」等按键 |

具体的动作和台词看角色包，有的角色反应多，有的少。

## 点她时她说什么

先看有没有该说的，没有就随口回你一句：

1. 你的生日祝福，要她的[记忆](../talk/memory.md)里有你确认过的生日。
2. 早安，每天早上 5 点到下午 5 点半第一次点她时说，遇到节日会提到。
3. 当天的小结，下午 5 点半以后，有记录才说。

连着点几下算一次。

> [!NOTE]
> 接了模型时，每次点她说话都会请求一次模型，花一点额度。跳舞和实时协作时，点她只有动作，不说话。

## 设置

都在[设置 › 角色与桌面](app:settings/behavior/beh.touch)。

| 设置 | 作用 | 默认 |
| --- | --- | --- |
| [触碰互动](app:settings/behavior/beh.touch) | 摸头，和不同部位的不同反应。关掉后点她仍有一般的反应 | 开 |
| [捏脸互动](app:settings/behavior/beh.pinch) | 按住脸颊拖动 | 关 |
| [注视鼠标指针](app:settings/behavior/beh.mouse) | 视线跟着鼠标 | 开 |
| [唤醒或解锁时问候](app:settings/behavior/beh.greet) | 你离开一阵再回来时，她看你一眼或打招呼，见[她平时会做什么](behavior.md) | 开 |
| [点击角色](app:settings/behavior/avatar_click) | 选「打开快速输入」后，点她还会弹出输入框 | 角色互动 |
| [悬浮快捷键提示](app:settings/behavior/beh.hint) | 停在她身上时浮出按键 | 开 |

## 常见问题

**点她没有反应**：看菜单栏（Windows 是任务栏右下角）的图标是不是向下的箭头。是的话开着[鼠标穿透](click-through.md)，按 {key:hk_pass} 关掉。

**停在她身上没有浮出按键**：她走动时不会出现，等她停下。还没有，看「悬浮快捷键提示」开着没有。

**双击后的每日简报是灰的**：先打开[每日简报](app:features/plugins.daily_brief)和[屏幕感知](app:features/plugins.screen_awareness)。
