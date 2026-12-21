---
id: screen-reading
group: sense
title: 屏幕识读
order: 2
plugin: screen_reading
target: {"page":"features","item":"plugins.screen_reading"}
tour: teach-reading
related: quick-input, screen-awareness
---

**做什么**：按快捷键时，让角色读一次当前屏幕、选中的文字或剪贴板。开关在[功能 › 屏幕识读](app:features/plugins.screen_reading)，默认关着，需要屏幕录制权限。

**怎么用**：按 {key:hk_look}，或鼠标悬停角色 0.3 秒后点「屏幕识读」，她会看一眼当前屏幕再回答你。选中一段文字后按 {key:hk_sel}，文字会带进快速输入框；没选中文字时读剪贴板。

**指着讲与一步步带**：开启屏幕识读并授予系统「辅助功能」权限后，她能读取当前窗口的控件结构：回答「某个按钮在哪」时会在屏幕上画框并移动指示物指给你看；需要手把手教学时还能逐项框出目标，等你点完再提示下一步。

**开了会怎样**：只有你主动触发那一下才读，平时不会持续采集。打开[屏幕识读时附带截图](app:features/shot)后，每次会用掉 1 张每日截图配额，超出上限后只发文字。改了开关要重启后台服务才生效。
