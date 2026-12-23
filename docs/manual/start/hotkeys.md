---
id: hotkeys
group: start
title: 快捷键
order: 2
target: {"page":"settings","group":"keys"}
related: first-steps, wheel, quick-input, voice
---

常用的操作都能用鼠标完成：停在她身上有按键，右键点她有轮盘。想更快时再用快捷键。

## 全局快捷键

在任何应用里都有效。

| 操作 | 按键 | 在哪改 |
| --- | --- | --- |
| 打开快速输入 | {key:hk_quick} | [设置 › 快捷键](app:settings/keys/hk_quick) |
| 显示或隐藏角色 | {key:hk_hide} | [设置 › 快捷键](app:settings/keys/hk_hide) |
| 打开快捷轮盘 | {key:hk_wheel} | [设置 › 快捷键](app:settings/keys/hk_wheel) |
| 切换全局鼠标穿透 | {key:hk_pass} | [设置 › 快捷键](app:settings/keys/hk_pass) |
| 按住说话 | {key:hk_ptt} | [功能 › 语音](app:features/hk_ptt) |
| 点按语音输入 | {key:hk_talk} | [功能 › 语音](app:features/hk_talk) |
| 触发屏幕识读 | {key:hk_look} | [功能 › 屏幕识读](app:features/hk_look) |
| 读取当前选中文本 | {key:hk_sel} | [功能 › 屏幕识读](app:features/hk_sel) |

语音和屏幕识读的键，要对应的功能开着才有用。

## 主窗口里的快捷键

这些键固定，不能改。Windows 上把 ⌘ 换成 Ctrl。

| 操作 | 按键 |
| --- | --- |
| 搜索页面、功能和手册 | {key:hk_cmdk} |
| 主页、每日简报、对话、记忆 | ⌘0、⌘1、⌘2、⌘3 |
| 角色、任务、功能 | ⌘4、⌘5、⌘6 |
| 设置 | ⌘, |
| 在设置里搜索 | ⌘F |
| 派发任务：打开对话，光标在输入框里 | ⌘N |
| 换到上一个或下一个页签 | Q、E |
| 回上一级，已在页面最上层时回主页 | Esc |

[每日简报](app:features/plugins.daily_brief)关着时，⌘1 没有反应，设置里的这张表也不列出它；要先在功能页打开每日简报。[派发任务与定时任务](app:features/plugins.personal_agent)关着时，表里不列出 ⌘N，但照样能按：它直接带你到这个功能的开关。

按住 ⌘ 时，界面上会显示各个位置对应的键。正在输入框里打字时，Q、E 和 Esc 不会切换页面。

## 改一个快捷键

1. 找到那一行，点「更改」。
2. 在 15 秒内按下新的组合。按 Esc 取消。

那一行出现「已保存」就好了，马上生效；改错了再点「更改」。点「清除」则不再占用这个键。

组合里要有 ⌃、⌥ 或 ⌘（Windows 是 Ctrl 或 Alt，Win 键不能用），再加一个字母、数字或空格；也可以单独用 F1 到 F12。只有「按住说话」能单独用右侧的 Option 或 Ctrl。

> [!NOTE]
> 在 Mac 上，用单独的右 Option 说话要给「输入监控」权限。换成普通组合键就不需要。

想全部改回来，用[恢复默认设置](app:settings/about/reset)；它会把其他普通设置也一起恢复，见[搜索和恢复默认](../basics/settings-search.md)。

## 常见问题

| 提示 | 怎么办 |
| --- | --- |
| 已被「…」占用 | 和应用里另一个键重复了，换一个，或先清除那一个 |
| 和 macOS「切换输入法」冲突（Windows 上写作：和系统「切换输入法」冲突） | 点旁边给出的替代组合 |
| 未能注册，可能已被其他应用占用 | 换一个组合，或在那个应用里让出这个键 |
| 未检测到有效按键 | 点「更改」后 15 秒内没有按，再来一次 |

**按数字键没反应**：那一页的功能全都关着。到[功能](app:features)页打开。
