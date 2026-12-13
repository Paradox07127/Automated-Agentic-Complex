---
id: no-voice
group: trouble
title: 她不说话或没声音
order: 2
target: {"page":"settings","group":"speak","item":"tts"}
related: voice, ai-chat, copy-diagnostics
---

**她完全不回复**：先看「设置 › 内核」里的「AI 对话」是否开着，再看模型能不能连上（见「模型连不上」）。

**有文字没声音**：

1. 到「设置 › 交流」，确认「语音」开着、「语音输出」没关、「语音音量」不是 0。
2. 在「设置 › 交流 › 语音合成」点「测试」，看语音服务能否连上；没连上时这里会写明原因。
3. 只有某个角色偏轻，到「角色」页的「声线 › 参数」调她的响度补偿。

还不行就复制诊断信息，再看[排障 › 声音](../../troubleshooting.md#声音)。
