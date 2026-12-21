---
id: daily-brief
group: sense
title: 每日简报
order: 4
plugin: daily_brief
target: {"page":"features","item":"plugins.daily_brief"}
related: screen-awareness, coding-sessions
---

**做什么**：每天根据前一天的屏幕感知记录，自动写好日报和周报。开关在[功能 › 每日简报](app:features/plugins.daily_brief)，默认关着。

**怎么设**：打开「每日简报」就会每天写日报；要周报，在它的详情里再打开[启用每周简报](app:features/brief_weekly)。在[简报生成时间](app:features/briefHour)选一个钟点，按系统时区算。挑一个你通常开着电脑的时间；那时电脑没开，就在之后开机时补写。

**开了会怎样**：主窗口的[每日简报](app:overview)页按天列出这一天发生的事和每小时的活动；切到「7 天」或「30 天」看对话日历，每格是一天的对话次数，颜色越深越多，没有记录的日子画斜纹、不能点开。到点写日报和周报时，每写一次调用 1 次模型。它要靠屏幕感知的记录，没开[功能 › 屏幕感知](app:features/plugins.screen_awareness)就写不出内容。改了开关，后台服务会自己重启，等几秒生效。
