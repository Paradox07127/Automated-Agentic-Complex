---
id: install
group: start
title: 安装、更新和卸载
order: 4
target: {"page":"settings","group":"about","item":"update"}
related: first-steps, menu-icon, local-data
---

怎么装上应用、保持最新，以及不用时怎么清干净。

## 电脑要求

| | Mac | Windows |
| --- | --- | --- |
| 系统 | macOS 15 或更新；用语音输入要 macOS 26 | 64 位的 Windows 10 或 11 |
| 处理器和显卡 | Apple 芯片 | 支持 Vulkan 的显卡和较新的驱动 |
| 语音模型 | 约 3.8 GB 内存 | 约 4.7 GB 显存 |

## 安装

到[下载页](https://github.com/Paradox07127/Automated-Agentic-Complex/releases)选一个版本。写着 Pre-release 的是测试版，更新更快但可能不稳定；想要稳定的，往下找没有这个标记的最新一个。

**Mac**

1. 下载 `.dmg` 文件并打开。
2. 把应用拖进「应用程序」，再从那里打开它。

程序坞里不会有图标，它在屏幕右上角的菜单栏里。

**Windows**

1. 下载名字以 `Setup.exe` 结尾的文件，双击打开。安装包还没有签名，系统可能先弹出一个提示。
2. 选好位置，点「安装」。位置要选本机硬盘上的空文件夹。

`Portable.zip` 是免安装版，整个解压后再打开。它不能设置开机启动。

免安装版会在注册表里写一项 `HKEY_CURRENT_USER\Software\Classes\AppUserModelId\local.agenticcomplex.companion`，里面是应用的名字和图标，有了它 Windows 才显示系统通知。删掉解压出来的文件夹后，这一项会留着，可以用「注册表编辑器」删掉。

其他扩展名的文件是给自动更新用的，不用下载。

## 更新

打开着[自动检查更新](app:settings/about/update)时，应用启动后查一次，之后每 6 小时查一次。每个新版本只在「最近消息」里提示一次，不会自己下载：

1. 点那条消息，或打开[设置 › 关于](app:settings/about/update)，点「下载」。
2. 下好后点「立即重启更新」，或者留到下次打开时再装。

想马上查，点「立即检查」。每个版本改了什么，在主页左上角的信箱里看。

[更新渠道](app:settings/about/updateChannel)决定收哪种版本：

| 渠道 | 收到什么 |
| --- | --- |
| 稳定版 | 只有正式发布的版本 |
| 开发版 | 正式版和测试版，更新更频繁，可能不稳定 |

更新不会动你的角色、对话、记忆和设置。

## 卸载

卸载应用不会删掉你的数据，重新安装后还能接着用。想清得干干净净，按这个顺序做：

1. 在[删除所有本地数据](app:settings/privacy/delall)点「删除全部」，清掉对话和记忆。
2. 关掉[Claude Code 桌面审批](app:features/hooks)和[外部智能体接入](app:features/plugins.external_access)，它们写进 Claude Code、Codex 等程序设置里的条目才会删掉。
3. 关掉[登录电脑后自动启动](app:settings/general/login)，再退出应用。
4. Mac 把应用移到废纸篓；Windows 在系统设置的应用列表里卸载。
5. 删掉留下的文件夹和密钥，位置见[本地数据](../privacy/local-data.md)。

## 常见问题

**提示「仅正式安装的应用支持检查更新」**：你用的不是正式安装的版本，到下载页手动下载新版。

**从开发版换回稳定版，没有动静**：点一次「立即检查」，应用才会问你要不要装回版本较低的稳定版。

**提示「应用缺少界面资源文件」**：安装不完整。重新下载安装；免安装版要整个解压后再开。

**想看版本号和字体许可**：都在[设置 › 关于](app:settings/about/ver)。
