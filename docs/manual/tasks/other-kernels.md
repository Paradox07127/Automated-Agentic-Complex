---
id: other-kernels
group: tasks
title: 外部内核接入
order: 4
plugin: harness_bridge
target: {"page":"settings","group":"kernel","item":"kernel"}
tour: teach-kernel
related: ai-chat, model-offline, coding-sessions
---

**做什么**：改用你电脑上已经装好的 Claude Code、Codex 或其他兼容的智能体来执行对话和任务。不开时只用应用自带的 Pi 内核。

**怎么开**：在[设置 › AI 引擎](app:settings/kernel/kernel)点开第 ① 步「谁来回答」里的「更换内核」，选中 Claude Code 或 Codex 等，「外部内核接入」会跟着一起打开，再点底部的「应用」保存。用之前要先在电脑上装好并登录对应的程序。

**花费**：它们用自己的账号和额度，不走应用里配的模型账号；Codex 选了「使用 API 凭据」时，用应用里存的 OpenAI Key。第一次开启或关闭「外部内核接入」时，后台服务会自己重启，等几秒生效；已经开启时在多个外部内核间切换，点「应用」即可生效。
