---
id: dispatch-tasks
group: tasks
title: 派发任务与定时任务
order: 1
plugin: personal_agent
target: {"page":"features","item":"plugins.personal_agent"}
related: computer-use, coding-sessions, other-kernels
---

**做什么**：让角色在后台完成较长的任务，也可以设定定时任务。开关在[功能 › 派发任务与定时任务](app:features/plugins.personal_agent)，默认关着。

**要准备什么**：在同一处的[授权访问目录](app:features/scope)里至少授权一个文件夹，她只能读取你授权的文件夹里的文件。执行任务按模型实际用量计费。

**怎么用**：在对话里告诉她要做什么，要花时间的事她会放到后台做，需要时交给 Claude Code 或 Codex。想定期做的事也直接跟她说，比如「每周五下午整理周报」，她会提议一个定时任务，启用后她会按时自己开工。主窗口的[任务](app:tasks)页用来查看进度、回答她的问题、审批和停止；在[任务 › 定时](app:tasks/sched)里可以启用定时任务，或改时间和要求。

改了开关，后台服务会自己重启，等几秒生效。
