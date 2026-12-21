---
id: model-offline
group: trouble
title: 模型连不上
order: 3
target: {"page":"settings","group":"kernel","item":"kcur"}
related: ai-chat, other-kernels, copy-diagnostics
---

她回复失败或一直没有回应时，按顺序试：

1. 到[设置 › AI 引擎](app:settings/kernel/kcur)看顶部的步骤条：「谁来回答」「账号」「模型」三格里标着「停在这里」的那一格写着原因，点它的按钮去改；点格子本身会展开下面对应的那一节。外部内核停在「账号」时，格子里有登录命令、「复制」「在终端运行」和「重新检测」。用应用自带的 Pi 内核时，「模型」格里的「测试连接」带你到测试的那一行。
2. 提示网络问题时，检查网络和系统的代理设置；应用自动使用系统的代理设置，改过后重启后台服务生效。
3. 提示额度用完或请求太频繁时，等一会儿或检查模型账号的额度；应用自己的每日上限在[设置 › AI 引擎 › 用量上限](app:settings/kernel/capUsd)，步骤条最后一格显示今天花了多少。

界面显示后台服务未运行时，可以从菜单栏（Windows 上是任务栏右下角）的应用图标菜单选「重启后台服务与角色」。更多见[排障 › 对话与模型](../../troubleshooting.md#对话与模型)。
