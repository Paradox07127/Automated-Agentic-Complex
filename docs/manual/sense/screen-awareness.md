---
id: screen-awareness
group: sense
title: 屏幕感知
order: 1
plugin: screen_awareness
target: {"page":"features","item":"plugins.screen_awareness"}
related: filters, daily-brief, screen-reading, local-data
---

让她知道你正在用哪个应用、忙了多久，这样她能挑合适的时候开口，也能写每日简报。默认关着。

它和[屏幕识读](screen-reading.md)不同：屏幕感知一直在后台记录你用了什么；屏幕识读只在你按下的那一刻看一眼。

## 打开它

1. 打开[功能 › 屏幕感知](app:features/plugins.screen_awareness)，点「开启」。
2. 按提示给权限。Mac 要屏幕录制、辅助功能和自动化（浏览器），Windows 不用。
3. 等后台服务重启完，大约几秒。

## 打开后，什么会发给模型

> [!WARNING]
> 只要屏幕感知开着，你每次和她说话，应用都会告诉模型：你大概在做什么、今天用了多久电脑，以及**今天用得最多的 5 个应用的名字和时长**。下面的选项全都关着也一样。不想让某个应用出现在里面，把它加进[排除名单](../privacy/filters.md)。

想让她知道得更多，再打开这些。默认全都关着，改了马上生效：

| 设置 | 多出来什么 |
| --- | --- |
| [读取窗口文本](app:features/wintext) | 前台窗口里的文字。选「焦点内容」只读你正在看的那部分，「窗口摘要」读得更多 |
| [允许读取网页正文](app:features/web) | 网页的文字、窗口标题、网址和你选中的文字 |
| [允许读取当前输入文本](app:features/typing) | 你正在输入的文字。密码框除外 |
| [记录操作时间线](app:features/actions) | 点击、切换窗口这类操作的顺序，以及你现在用的应用 |

关掉其中一项时，已经收集的那部分会一起删除，应用会先问你。

发出去之前，密钥、邮箱和电话会遮住，见[排除名单与脱敏](../privacy/filters.md)。用本机模型时，这些都不离开你的电脑。

## 临时停一下

右键点她，选「免打扰 › 暂停观察」，1 小时后自动恢复。把她隐藏起来，也会停止观察。

## 删掉已经记下的

- [清除最近观察记录](app:features/delrecent)：删掉最近 15 分钟、1 小时或今天的。
- [清空活动记录](app:features/delact)：全部删掉。

从这些记录整理出来的记忆会一起删，你和她的对话不受影响。

## 关掉以后

她不再知道你在做什么，主动搭话会少很多，每日简报也写不出内容。[排除名单](../privacy/filters.md)仍然管着屏幕识读。
