---
id: game-dailies
group: tasks
title: 游戏日常
order: 6
plugin: game_dailies
target: {"page":"features","item":"plugins.game_dailies"}
related: ai-chat, move-and-mouse, permissions
---

按「开始」，或者说一声「帮我清日常」，她就用你自己装的工具替你做每日任务：《明日方舟：终末地》用 MaaEnd，《明日方舟》用 maa-cli。两个游戏各跑各的，可以同时进行。开关在[功能 › 游戏日常](app:features/plugins.game_dailies)，默认关着。

> [!WARNING]
> **账号有被永久封禁的风险，请自己决定要不要用。**
>
> - 终末地国服用户协议禁止用「非鹰角网络开发的或未经授权的第三方软件」玩游戏，处罚包括永久禁止登录。
> - 终末地国际服条款点名禁止模拟用户操作的软件。
> - 终末地官方在 2026 年 7 月 1 日公示过，正在封停使用第三方工具的账号。
> - 我们没有核对过明日方舟的协议，第三方工具同样可能违反协议。
>
> 我们没有查到有人因为 MaaEnd 被封的可靠报告，但没查到不等于安全。

> [!NOTE]
> 这两项联动都还没有在真实游戏里验证过。第一次用时请在旁边看着。

先打开 [AI 对话](app:features/plugins.light_ai)，再打开「游戏日常」的开关，然后在「刷哪个游戏」里选你要刷的，下面只显示这个游戏的设置。两个都玩，就换过去再准备另一个。

## 准备终末地

1. 到 [MaaEnd 的官方发布页](https://github.com/MaaEnd/MaaEnd/releases/latest)下载并解压。本应用不附带 MaaEnd，也不会替你下载。
2. 打开 MaaEnd，按它的说明连上游戏，配好一份任务清单，手动跑通一次，然后关掉它。它要的系统权限给 MaaEnd 就行，不用给本应用。
3. 在[功能 › 游戏日常](app:features/plugins.game_dailies)选「终末地」，再选 MaaEnd 所在的文件夹。
4. 有几份配置时，选一份来运行。只有一份时不用选。

MaaEnd 设置里的「Web 服务」要保持启用（默认就是），她靠它看进度和叫停。

## 准备明日方舟

maa-cli 是 MAA 的命令行版本。本应用不附带它，也不会替你下载。它的命令在 macOS 的「终端」或 Windows 的 PowerShell 里运行。

1. 先装 [Git](https://git-scm.com/)：maa-cli 用它下载游戏资源。不想装，看下面的「不装 Git」。
2. 安装 maa-cli：

   macOS（要先有 [Homebrew](https://brew.sh/)）：

   ```bash
   brew install MaaAssistantArknights/tap/maa-cli
   ```

   Windows：

   ```powershell
   winget install maa-cli
   ```

3. 下载 MaaCore 和资源，装好后约占 650 MB。Windows 上如果失败，先按 [maa-cli 的安装说明](https://github.com/MaaAssistantArknights/maa-cli/blob/main/crates/maa-cli/docs/zh-CN/install.md)装好 VC++ 运行库再试：

   ```bash
   maa install
   ```

4. 在[功能 › 游戏日常](app:features/plugins.game_dailies)选「明日方舟」。一般会自动找到 maa-cli；没找到时，点「选择文件」选它的程序文件（macOS 上叫 `maa`，Windows 上叫 `maa.exe` 或 `maa-cli.exe`）。点「自动找」会丢开你选的文件，重新去找。
5. 选好服务器，再选游戏在哪里：

| 游戏在哪里 | 适用 |
| --- | --- |
| 用 maa-cli 里的设置 | 你已经给 maa-cli 写过连接配置。有 `profiles/default` 时默认用它 |
| PlayCover | 只有 macOS。要先在 PlayCover 里给游戏打开 MaaTools。B 服不能用，maa-cli 不支持 |
| MuMu 模拟器 | 只有 macOS |
| 应用宝 | 只有 Windows |
| 其他模拟器 | 电脑上要有 `adb`，并且能在命令行里直接运行 |

「PlayCover」和「其他模拟器」可以填连接地址，不填就用 maa-cli 自己找到的。模拟器要由你先打开，她不会替你开。

### 不装 Git

`maa dir config` 会显示 maa-cli 的配置文件夹。在里面新建 `cli.toml`，写上下面三行，再运行 `maa install`：

```toml
[resource.source]
type = "git"
backend = "libgit2"
```

### 标准日常

不用自己写清单，应用内置了一份「标准日常」。它先开始游戏，再按下面的顺序做，每项都可以在「做哪些」里单独关掉。都关掉就只开始游戏：

| 任务 | 怎么做 |
| --- | --- |
| 公开招募 | 最多招 4 次，确认 3、4、5 星，时限都是 9 小时。出现 6 星标签时不选，留给你。没有好标签时会刷新，不用加急许可 |
| 基建换班 | 所有设施，无人机用在龙门币，心情低于 30% 就换下 |
| 信用商店 | 访问好友、收信用、购物。先买招聘许可，不买碳、家具、加急许可和几位干员的信物 |
| 刷理智 | 打你填的关卡，不填就打上次那关。不吃理智药，不碎石头 |
| 领取奖励 | 只领每日和每周任务的奖励，不领邮件 |

想要别的做法，就给 maa-cli 写自己的[任务清单](https://github.com/MaaAssistantArknights/maa-cli/blob/main/crates/maa-cli/docs/zh-CN/config.md)，再在「任务清单」里选它。这时关卡、服务器和做哪些都以清单为准，设置里也不再显示这几行。

## 开始、看进度、停下

在[功能 › 游戏日常](app:features/plugins.game_dailies)里先选游戏，它的名字那一行有「开始」按钮，在跑时变成「停下」。这一行写着正在做第几项、为什么不能开始，或者上次什么时候跑的、结果如何。展开它能看到每一项的结果。

也可以直接跟她说：

| 你说 | 她做什么 |
| --- | --- |
| 「帮我清日常」 | 开始「刷哪个游戏」里选的那个 |
| 「帮我清明日方舟的日常」 | 开始你说的这个，不看设置里选了哪个。说「两个都清」就两个都开始 |
| 「日常做到哪了」 | 告诉你哪几项做完了、现在在做哪一项。没在跑时，告诉你上次的结果 |
| 「停下日常」 | 停下正在跑的。确认停了，她才说停了 |

运行时，她旁边的状态图标写着哪个游戏做到第几项。跑完后，她会说结果，并弹出一张卡片：全做成了，或者哪几项没做成。为什么没做成，要看那个工具自己的日志：MaaEnd 的运行日志，或者 `maa dir log` 显示的文件夹。

只有你按「开始」或开口，她才会开始，不能定时。

## 她或设置里可能会说

| 看到或听到的 | 怎么办 |
| --- | --- |
| 一项都没有开始 | 多半是没连上游戏。看看游戏或模拟器开着没有，「游戏在哪里」选对没有 |
| 没有这份配置或清单了 | 改过名或删掉了，到设置里重新选。她不会改跑别的 |
| MaaEnd 已经开着 | 先关掉 MaaEnd，再开始一次。她不接手已经开着的 MaaEnd |
| 和 MaaEnd 断了联系，不确定停没停 | 去看一眼 MaaEnd |
| 我重启过，跟丢了 | 本应用的后台服务中途重启了，MaaEnd 可能还在跑。她不会自己再跑一遍，去看一眼 MaaEnd |
| 没找到 maa-cli | 按上面装好，或者在设置里选它的程序文件 |
| 还没有 MaaCore | 运行一次 `maa install` |
| maa-cli 不肯运行这份清单 | 清单或连接配置有错。自己的清单可以运行 `maa run 清单名 --dry-run` 看原因，它不会连接游戏 |
| 现在没有要做的 | 你的清单写了条件，今天没有一项符合 |
| 上次我关掉的时候停下了 | 退出本应用会停下 maa-cli。要接着做，再开始一次 |

## 需要留意

- **Windows 会弹管理员确认**：MaaEnd 要用管理员身份运行，你点「是」以后才会开始。
- **她可能挡住游戏画面**：MaaEnd 在 Windows 上用前台方式操作时，她站在游戏上面可能影响识别。先让她走开，或把她隐藏。她不会自动让开。
- **MaaEnd 会占用鼠标键盘**：是否占用，由你在 MaaEnd 里选的操作方式决定。
- **关掉这项功能或退出应用**：正在跑的 maa-cli 会停下。MaaEnd 是你自己的窗口，会继续跑，只是她不再看进度；要停请在 MaaEnd 里停。游戏不会被关掉。

## 她读什么

只读两个工具的配置名或清单名、任务名和每项的结果。配置和日志里可能有切换账号用的手机号，她不保存、不传给模型，也不写进日志。任务名和结果会随对话发给你正在用的模型。应用自己写的「标准日常」和连接地址存在本机。
