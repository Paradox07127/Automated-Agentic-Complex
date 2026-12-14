---
id: model-offline
group: trouble
title: 模型连不上
order: 3
target: {"page":"settings","group":"kernel","item":"kcur"}
related: ai-chat, other-kernels, copy-diagnostics
---

她回复失败或一直没有回应时，按顺序试：

1. 到「设置 › AI 引擎」点「重新检测」，看停在哪一步；登录过期、没选模型都在这一页改。用应用自带的 Pi 内核时，「模型」里还有「测试连接」。
2. 提示网络问题时，检查网络，以及「设置 › 通用 › 网络」里的「代理」。
3. 提示额度用完或请求太频繁时，等一会儿或检查模型账号的额度；应用自己的每日上限在「设置 › AI 引擎 › 用量上限」。

界面显示后台服务未运行时，可以从菜单栏（Windows 上是任务栏右下角）的应用图标菜单选「重启后台服务与角色」。更多见[排障 › 对话与模型](../../troubleshooting.md#对话与模型)。
