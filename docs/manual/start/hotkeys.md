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
| 播放或暂停舞蹈、上一支、下一支、停止、打开舞蹈页 | 默认没有设 | [设置 › 快捷键](app:settings/keys/hk_song_toggle) |

语音和屏幕识读的键，要对应的功能开着才有用。

## 在她身上按住的键

| 操作 | 按键 | 在哪改 |
| --- | --- | --- |
| 转镜头（拖动）、变大变小（滚轮） | 按住 {key:hk_figure} | [设置 › 快捷键](app:settings/keys/hk_figure) |
| 调高低（转镜头时上下拖动） | 再按住 {key:hk_rise} | [设置 › 快捷键](app:settings/keys/hk_rise) |
| 拖到窗口上，问她这个窗口 | 按住 {key:hk_ask} 松手 | [设置 › 快捷键](app:settings/keys/hk_ask) |

转镜头的键和调高低的键不能一样：把其中一个选成另一个的键，两个会对调。

## 主窗口里的快捷键

都能在[设置 › 快捷键 › 主窗口内](app:settings/keys/hk_page_home)改。

| 操作 | 按键 |
| --- | --- |
| 搜索页面、功能和手册 | {key:hk_cmdk} |
| 主页、每日简报 | {key:hk_page_home}、{key:hk_page_overview} |
| 对话、记忆 | {key:hk_page_chat}、{key:hk_page_memory} |
| 角色、任务 | {key:hk_page_character}、{key:hk_page_tasks} |
| 功能、设置 | {key:hk_page_features}、{key:hk_page_settings} |
| 搜索当前页（页面有搜索框时） | {key:hk_find} |
| 派发任务：打开对话，光标在输入框里 | {key:hk_new} |
| 关闭窗口 | {key:hk_close} |
| 换到上一个、下一个页签 | {key:hk_tab_previous}、{key:hk_tab_next} |
| 回上一级，已在页面最上层时回主页 | Esc，不能改 |

舞蹈页还有自己的一组键，见[舞蹈](../character/mmd.md)。正在输入框里打字时，换页签的键、舞蹈页的键和 Esc 不起作用。

## 改一个快捷键

1. 找到那一行，点「更改」。
2. 在 15 秒内按下新的组合。按 Esc、离开这一页或切到别的窗口都会取消。

那一行出现「已保存」就好了，马上生效；改错了再点「更改」。点「清除」则不再占用这个键。

全局快捷键和主窗口里的键，组合里要有 ⌃、⌥ 或 ⌘（Windows 是 Ctrl 或 Alt，Win 键不能用），再加一个字母、数字、标点或空格；也可以单独用 F1 到 F12。换页签和舞蹈页的键可以只用一个键，比如 Q、空格、方向键。只有「按住说话」能单独用右侧的 Option 或 Ctrl。

> [!NOTE]
> 在 Mac 上，用单独的右 Option 说话要给「输入监控」权限。换成普通组合键就不需要。

改过的那一行有「恢复默认」。想把快捷键全部改回来，点这一页最下面的「快捷键全部恢复默认」。

## 常见问题

| 提示 | 怎么办 |
| --- | --- |
| 已被「…」占用 | 和应用里另一个键重复了，换一个，或先清除那一个。F2（重命名）和快速输入里的 ⌘J、⌃J（Windows 是 Ctrl+J，转到对话页）是固定的，全局快捷键只能换一个 |
| 和 macOS「切换输入法」冲突（Windows 上写作：和系统「切换输入法」冲突） | 点旁边给出的替代组合 |
| 复制、粘贴、撤销这类系统通用键 | 每个应用都要用它们，不能拿来做别的 |
| 未能注册，可能已被其他应用占用 | 换一个组合，或在那个应用里让出这个键 |
| 未检测到有效按键 | 点「更改」后 15 秒内没有按，再来一次 |

**快捷键打开的页面写着「已关闭」**：那一页要用的功能关着。点页面上的「前往开启」，或到[功能](app:features)页打开。
