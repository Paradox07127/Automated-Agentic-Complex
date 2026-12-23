---
id: copy-diagnostics
group: trouble
title: 复制诊断信息
order: 1
target: {"page":"settings","group":"about","item":"copydiag"}
related: no-voice, model-offline, avatar-missing
---

求助时附上诊断信息，别人能更快看出哪里出了问题。

1. 打开[设置 › 关于](app:settings/about/copydiag)，在「复制诊断信息」点「复制」。也可以点主页上方的「后台」，在诊断页下方点它。
2. 看到「诊断信息已复制」后，粘贴到你的问题描述里。

再写上你做了什么、本来想看到什么、实际看到什么。

## 里面有什么

| 有 | 没有 |
| --- | --- |
| 应用版本和系统 | 对话和记忆 |
| 后台服务和角色是否在运行；你用「本机命令」或「SSH」接入、正在用的服务也在内。应用内置的语音不单列 | 窗口标题和文件路径 |
| 出错的代码、次数和时间 | 日志原文 |
| 应用崩溃时留下的转储的文件名 | 转储的内容 |

它只放进剪贴板，不会自己发给任何人。

## 需要日志时

别人向你要日志的话，先在[设置 › 关于](app:settings/about/dev)打开「开发者模式」（[它能看什么](../basics/developer-mode.md)），再点「日志目录」旁的「打开」。日志里可能有文件名和报错原文，发出去之前先看一遍。

想自己查，看[排障](../../troubleshooting.md#复制诊断信息)里的全部错误码。
