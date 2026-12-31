---
id: app-look
group: look
title: Dark mode, text size and display language
order: 4
target: {"page":"settings","group":"general","item":"appTheme"}
related: picture, reply-language, settings-search, switch-character
---

To switch between dark and light, make the text bigger or change the display language, go to [Settings › General](app:settings/general/appTheme). Changes take effect at once. You do not need to restart.

These settings change the app's own windows. To set how finely she is drawn, see [Picture quality, frame rate, visual effects and weather](picture.en.md).

## Appearance

| Setting | Options and effect | Default |
| --- | --- | --- |
| [Theme](app:settings/general/appTheme) | **Light**, **Dark**, or **System**: when your computer turns dark, the app turns dark too. The main window, bubbles and menus change together | System |
| [Window Background](app:settings/general/winBg) | **Frosted** lets the desktop behind the window show through; **Opaque** saves more power and makes text clearer | Frosted |
| [Frosted Glass Strength](app:settings/general/glassAlpha) | 35% to 75%. The higher the value, the thicker the backing color and the less of the desktop shows through. Not available with Opaque | 55% |
| [Interface Scale](app:settings/general/uiZoom) | 90% to 125%. Text and buttons in the main window change together, and a window too small for them grows | 100% |
| [Reduce Motion](app:settings/general/reduceMotion) | **System**, or **On**: far fewer animations when you switch pages and press buttons | System |
| [Interface Sounds](app:settings/general/uiSounds) | Plays the game's sounds when you press buttons and change tabs or switches in the main window. An app without the game's art has no such row | Off |

**Text is too small**: Raise **Interface Scale**. It only affects the main window; she and her bubbles on the desktop stay the same. To change her size, use **Operator Size** in [Graphics](app:settings/render/rnd.quality).

**Text is hard to read**: Set **Window Background** to **Opaque**, or raise **Frosted Glass Strength**.

## Language

| Setting | What it controls | Default |
| --- | --- | --- |
| [Display Language](app:settings/general/uiLang) | The text in the main window, bubbles and menus: 简体中文, English, 日本語 | System |
| [Reply Language](app:settings/general/replyLang) | The language she replies and speaks in. See [Reply Language](../talk/reply-language.en.md) | Follow the Chat |

**System** uses the first supported language in your system's preferred languages. If none is supported, it uses English.

## Name animation when you switch Operators

[Title Animation on Operator Switch](app:settings/desktop/switchTitle) is on by default: when you [switch to another Operator](../character/switch-character.en.md), the new Operator's name appears in the middle of the screen and disappears once she shows up. Turn it off if you do not need it.

## Common questions

**I cannot choose Frosted**: On Windows, it needs Windows 11 22H2 or later. Older versions can only use Opaque.

**I chose Frosted but it is still opaque**: Check your system settings. If **Reduce transparency** is on on a Mac, or **Transparency effects** is off on Windows, it becomes opaque.

**I changed the display language, but she still speaks the old one**: The language she speaks is set by **Reply Language**.
