---
id: drop-file
group: her
title: 把文件、文字或链接拖给她
order: 8
related: quick-input, dispatch-tasks, import-pack, filters
---

想让她看一个文件、一段文字或一个网页，拖到她身上松手就行。

1. 把东西拖到她的身体上，松手。文件和文件夹也可以拖到她的[对话窗](bubble.md)上。
2. 旁边出现「拖给她」卡片，选一个。

| 拖什么 | 可以选 |
| --- | --- |
| 文件或文件夹 | 问她、读取文件（读取文件夹）、分析文件（分析文件夹；会另外写一份摘要文件） |
| 链接 | 问她、读取网页 |
| 一段文字 | 问她、翻译、解释 |

> [!WARNING]
> 只有「问她」会打开输入框，让你先写一句再发。其他几个点了就发出去。不想发，点右上角的 ✕。

「读取网页」要先[允许她联网](app:settings/kernel/webAccess)。AI 引擎选的是 Pi 时，读取、分析和「读取网页」还要先打开[派发任务与定时任务](app:features/plugins.personal_agent)，它默认关着；没打开时，文件和链接只有「问她」，文字仍有「翻译」和「解释」；这时文件拖到对话窗上，窗里会写明无法附带，角色、舞蹈和动作文件照样导入。几种东西一起拖，会直接打开输入框。

## 能读哪些文件

| 类型 | 大小 |
| --- | --- |
| 文本、代码、表格文本（`.md`、`.txt`、`.csv`、`.json` 等） | 1 MB 以内 |
| PDF、Word、Excel、PowerPoint | 50 MB 以内。长的分次读，一次最多 3.2 万字，能一直读到结尾 |
| 图片（`.png`、`.jpg`、`.gif`、`.webp`） | 要模型支持看图 |

一次最多 16 个。拖给她的文件和文件夹没有期限：在你[撤销授权](app:features/scope)或删掉那段对话之前，她一直能读。压缩包里的文件，先解压再拖：`.zip` 会被当成角色包，见下一节。

## 角色、动作和舞蹈文件

- `.acchar`、`.zip`、`.vrm`、`.pmx`、`.glb`、`.gltf`、`.fbx`：打开[角色](app:character)页，导入成角色，她不会读里面的内容。见[导入和管理角色包](../character/import-pack.md)。
- `.vmd`，可以带一个音频：打开[角色 › 舞蹈](app:character/mmd)，导入舞蹈库。先打开[舞蹈](app:features/plugins.dance)功能。
- `.bvh` 或 `.vrma`：直接导入当前角色的动作。一次只导入第一个。

## 把她拖到窗口上

想问某个窗口里的东西，把她拖过去：拖着她移到那个窗口上，按住 {key:hk_ask} 再松手（这个键能在[设置 › 快捷键](app:settings/keys/hk_ask)里换）。输入框会打开，并附上那个窗口。

这要先打开[屏幕识读](app:features/plugins.screen_reading)，并在[功能 › 屏幕感知](app:features/wintext)里打开「读取屏幕文字」，两项默认都关着。Mac 上还要给「辅助功能」权限：到[设置 › 隐私与数据 › 系统权限](app:settings/privacy/perms)，找到「辅助功能」，点「打开系统设置」，允许 Agentic Complex，回来点「重新检测」。Windows 上这个键和转镜头的键默认都是 Alt：先开始拖，再按 Alt；先按 Alt 会变成转镜头。

你发给她的内容会送到你选的模型。[排除名单](../privacy/filters.md)管的是她自己看屏幕，不管你主动拖给她的文件。
