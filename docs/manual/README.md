# 用户手册

这本手册讲应用里每项功能做什么、在哪、怎么开、开了会怎样。

正文里的 `{key:…}` 指全局快捷键（基础快捷键在「设置 › 快捷键」，语音与屏幕识读专属快捷键分别在「功能 › 语音」和「功能 › 屏幕识读」中修改），下表是它们的默认按键，改过的以你的设置为准：

| 写法 | 快捷键 | macOS | Windows |
| --- | --- | --- | --- |
| `{key:hk_ptt}` | 按住语音输入 | 按住右侧 Option | 按住右侧 Ctrl |
| `{key:hk_talk}` | 点按语音输入 | 未设置 | 未设置 |
| `{key:hk_quick}` | 打开快速输入 | ⌃⌥Space | Ctrl+Alt+Space |
| `{key:hk_hide}` | 显示或隐藏角色 | ⌃⌥H | Ctrl+Alt+H |
| `{key:hk_look}` | 触发屏幕识读 | ⌃⌥L | Ctrl+Alt+L |
| `{key:hk_sel}` | 读取当前选中文本 | ⌃⌥S | Ctrl+Alt+S |
| `{key:hk_pass}` | 切换全局鼠标穿透 | ⌃⌥P | Ctrl+Alt+P |
| `{key:hk_wheel}` | 打开快捷轮盘 | ⌃⌥R | Ctrl+Alt+R |
| `{key:hk_cmdk}` | 搜索 | ⌘K | Ctrl+K |

## 新手上路

- [第一次使用](start/first-steps.md)
- [快捷键](start/hotkeys.md)
- [功能和系统权限](start/permissions.md)
- [安装、更新和卸载](start/install.md)
- [认识主窗口](start/main-window.md)

## 认识她

- [拖动她、调大小](her/move.md)
- [点她、摸头和其他触碰](her/touch.md)
- [快捷轮盘](her/wheel.md)
- [快速输入](her/quick-input.md)
- [显示或隐藏她](her/hide.md)
- [鼠标穿透](her/click-through.md)
- [她什么时候会睡](her/sleep.md)
- [把文件、文字或链接拖给她](her/drop-file.md)
- [和她打牌](her/card-game.md)
- [她平时会做什么](her/behavior.md)
- [她身边的气泡和图标](her/bubble.md)

## 基本操作

- [搜索和恢复默认](basics/settings-search.md)
- [开机启动](basics/launch-at-login.md)
- [花费和每日上限](basics/usage-cap.md)
- [菜单栏图标](basics/menu-icon.md)
- [通知送达和免打扰](basics/notifications.md)
- [公告、手册、信箱和更新](basics/news.md)
- [开发者模式](basics/developer-mode.md)

## 对话与声音

- [AI 对话](talk/ai-chat.md)
- [语音：听她说、对她说](talk/voice.md)
- [Breeze 语音：模型、声线和情绪](talk/breeze-voice.md)
- [回复语言](talk/reply-language.md)
- [提醒](talk/reminders.md)
- [记忆：看她记住了什么](talk/memory.md)
- [陪你专注](talk/focus.md)

## 角色与外观

- [切换角色](character/switch-character.md)
- [导入和管理角色包](character/import-pack.md)
- [外观和外观模组](character/look-and-motion.md)
- [动作和表情](character/motions.md)
- [动作编排](character/motion-graph.md)
- [总览、设定和语音面板](character/profile.md)
- [舞蹈](character/mmd.md)
- [动作生成](character/motion-generation.md)
- [视频动捕](character/motion-capture.md)

## 感知与简报

- [屏幕感知](sense/screen-awareness.md)
- [屏幕识读](sense/screen-reading.md)
- [实时桌面协作](sense/screen-live.md)
- [每日简报](sense/daily-brief.md)
- [智能体会话](sense/coding-sessions.md)
- [回顾和项目：她记下的一天](sense/review.md)

## 任务

- [派发任务与定时任务](tasks/dispatch-tasks.md)
- [电脑操作](tasks/computer-use.md)
- [外部智能体接入](tasks/external-agents.md)
- [外部 AI 引擎接入](tasks/other-kernels.md)
- [自定义插件](tasks/plugins.md)

## 画面与行为

- [画质、帧率、光照和天气](look/picture.md)
- [和窗口互动](look/window-play.md)
- [全身、半身和拍照](look/camera.md)
- [深色、字号和界面语言](look/app-look.md)

## 隐私与数据

- [排除名单与脱敏](privacy/filters.md)
- [本地数据：存在哪、怎么删](privacy/local-data.md)

## 排障

- [复制诊断信息](trouble/copy-diagnostics.md)
- [她不说话或没声音](trouble/no-voice.md)
- [模型连不上](trouble/model-offline.md)
- [角色不显示](trouble/avatar-missing.md)

更多排查方法和全部错误码见[排障](../troubleshooting.md)。

## 写手册和公告

手册和公告只写一份，应用和文档网站读同一个文件。

- 应用只显示随它一起安装的手册；公告还会从网站取新的，所以旧版应用也会收到新公告。公告讲到只有新版才有的功能时，写上 `min_version`。
- 地址以 `app:` 开头的链接打开应用内的页面，在网站上显示成加粗的文字；应用里没有这个位置时，只显示文字，不能点。写法是 `app:<页面>[/<位置>]`：`app:settings/<分组>/<设置行>`、`app:features/<设置行>`（功能的开关是 `plugins.<功能>`）、`app:character/<页签>`、`app:memory/<页签>`、`app:tasks/<页签>`。
- 手册文件以它的 `id` 命名，放在分组同名的目录里，网站的地址由这两个名字组成。
- 应用和网站都支持的排版：三级标题（`##`、`###`、`####`，字号依次变小）、`**加粗**`、`*斜体*`、`~~删除线~~`、`` `代码` ``、`{key:…}`、链接、分级列表（下一级缩进三格）、表格（`:-:` 居中，`--:` 靠右）、`---` 分隔线、`<br>` 换行、代码块，以及 `> [!NOTE]`、`> [!TIP]`、`> [!WARNING]` 提示框。
- 图片放在 `docs/images/`（png、jpg、webp 或 svg，文件名只用英文、数字、点和横线），单独写一行 `![图片说明](../../images/<文件名>)`，公告里是 `../images/`。图片会打进安装包，先压缩到 300 KB 以内；说明写清图里是什么，图片还没随应用更新时，应用用它做链接。
- 单独一行的 `<!-- web -->` 之后的内容只在网站上显示，应用只显示它前面的部分。
- 公告放在 `docs/notices/<yyyy-mm-dd>-<英文短名>.md`。头部每行一个 `键: 值`：`id`、`tag`（`SYSTEM`、`GUIDE` 或 `RELEASE`）、`date`（和文件名里的日期相同）、`title`、`titleEn`，以及可选的 `banner`、`bannerEn`（配图上的一句短话）、`min_version` 和 `max_version`（适用的第一个和最后一个应用版本，写 `0.3.0` 或 `0.3.0-20261221.1`；只写 `0.3.0` 时包括它的所有构建）。头部后面先写中文正文，再写单独一行的 `<!-- en -->`，然后写英文正文；两种正文的第一段都用作摘要。
