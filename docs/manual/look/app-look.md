---
id: app-look
group: look
title: 深色、字号和界面语言
order: 4
target: {"page":"settings","group":"general","item":"appTheme"}
related: picture, reply-language, settings-search, switch-character
---

换深色或浅色、把字放大、改界面语言，都在[设置 › 通用](app:settings/general/appTheme)。改完马上生效，不用重启。

这里改的是应用自己的窗口。她画得多精细，在[画质、帧率、画面效果和天气](picture.md)里调。

## 外观

| 设置 | 选项和效果 | 默认 |
| --- | --- | --- |
| [界面主题](app:settings/general/appTheme) | 「浅色」「深色」，或「跟随系统」：电脑变深，应用也变深。主窗口、气泡和菜单一起变 | 跟随系统 |
| [窗口背景](app:settings/general/winBg) | 「磨砂」透出窗口后面的桌面；「不透明」更省电，字也更清楚 | 磨砂 |
| [磨砂强度](app:settings/general/glassAlpha) | 35% 到 75%。数值越大，底色盖得越厚，透出来的桌面越少。选了不透明就调不了 | 55% |
| [界面缩放](app:settings/general/uiZoom) | 90% 到 125%，主窗口里的字和按钮一起变；窗口太小放不下时，会跟着变大 | 100% |
| [减弱动态效果](app:settings/general/reduceMotion) | 「跟随系统」，或「开」：切换页面和按钮的动画少很多 | 跟随系统 |
| [界面音效](app:settings/general/uiSounds) | 在主窗口里点按钮、切换标签和开关时，播放游戏里的声音。应用里没有游戏素材时没有这一行 | 关 |

**字太小**：调大「界面缩放」。它只管主窗口，桌面上的她和气泡不变；她的大小在[画面](app:settings/render/rnd.quality)的「角色大小」里调。

**看不清字**：把「窗口背景」改成「不透明」，或把「磨砂强度」调大。

## 语言

| 设置 | 管什么 | 默认 |
| --- | --- | --- |
| [界面语言](app:settings/general/uiLang) | 主窗口、气泡和菜单上的字：简体中文、English、日本語 | 跟随系统 |
| [她回复用的语言](app:settings/general/replyLang) | 她用什么语言回你、说话，见[回复语言](../talk/reply-language.md) | 跟随对话 |

「跟随系统」会用系统首选语言里第一个支持的。一个都不支持时，用 English。

## 换角色时的名字动画

[换角色时显示名字动画](app:settings/desktop/switchTitle)默认开着：你[换一个角色](../character/switch-character.md)，屏幕中央会显示新角色的名字，她出现后就消失。觉得多余就关掉。

## 常见问题

**选不了磨砂**：Windows 要 Windows 11 22H2 或更新的版本，低于它只能用不透明。

**选了磨砂还是不透明**：看系统设置。Mac 上打开了「降低透明度」，或 Windows 上关掉了「透明效果」，就会变成不透明。

**改了界面语言，她还说原来的语言**：她说什么语言由「她回复用的语言」决定。
