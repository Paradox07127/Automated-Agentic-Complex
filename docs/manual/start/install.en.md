---
id: install
group: start
title: Install, update and uninstall
order: 4
target: {"page":"settings","group":"about","item":"update"}
related: first-steps, menu-icon, local-data
---

How to install the app, keep it up to date, and remove it completely when you no longer use it.

## System requirements

| | Mac | Windows |
| --- | --- | --- |
| System | macOS 15 or later; voice input needs macOS 26 | 64-bit Windows 10 or 11 |
| Processor and graphics | Apple silicon | A graphics card with Vulkan support and a recent driver |
| Voice model | About 3.8 GB of memory | About 4.7 GB of video memory |

## Install

Pick a version on the [download page](https://github.com/Paradox07127/Automated-Agentic-Complex/releases). Versions marked Pre-release are test versions: they update sooner but may be unstable. For a stable one, scroll down to the latest version without that mark.

**Mac**

1. Download the `.dmg` file and open it.
2. Drag the app into Applications, then open it from there.

It has no Dock icon; it is in the menu bar at the top right of the screen.

**Windows**

1. Download the file whose name ends in `Setup.exe` and double-click it. The installer is not signed yet, so the system may show a warning first.
2. Choose a location and click **Install**. Choose an empty folder on a local drive.

`Portable.zip` is the portable version: extract all of it, then open the app. It cannot open at login.

The portable version writes the registry key `HKEY_CURRENT_USER\Software\Classes\AppUserModelId\local.agenticcomplex.companion`, which holds the app's name and icon; Windows needs it to show system notifications. When you delete the extracted folder, this key stays; you can delete it with Registry Editor.

Files with other extensions are for automatic updates; you do not need to download them.

## Update

While [Check for Updates Automatically](app:settings/about/update) is on, the app checks once after it starts and then every 6 hours. It tells you of each new version once, in Recent Messages, and does not download by itself:

1. Click that message, or open [Settings › About](app:settings/about/update), then click **Download**.
2. When the download is done, click **Restart and Update**, or let it install the next time you open the app.

To check right away, click **Check now**. What each version changed is in the Mailbox at the top left of Home.

The [Update Channel](app:settings/about/updateChannel) decides which versions you get:

| Channel | What you get |
| --- | --- |
| Stable | Only released versions |
| Development | Released and test versions; more frequent updates that may be unstable |

Updates do not touch your Operators, chats, memories or settings.

## Uninstall

Uninstalling the app does not delete your data; after you install it again, you can carry on. To remove everything, do this in order:

1. Under [Delete All Local Data](app:settings/privacy/delall), click **Delete All** to delete chats and memories.
2. Turn off [Claude Code Desktop Approvals](app:features/hooks) and [External Agent Access](app:features/plugins.external_access); only then are the entries they wrote into the settings of Claude Code, Codex and other programs removed.
3. Turn off [Open at Login](app:settings/general/login), then quit the app.
4. On a Mac, move the app to the Trash; on Windows, uninstall it from the app list in system settings.
5. Delete the folders and keys that are left; where they are is in [Local data](../privacy/local-data.en.md).

## Common problems

**"Only the installed app can check for updates"**: you are not using an installed version. Download the new version by hand from the download page.

**Nothing happens after switching from Development back to Stable**: click **Check now** once; only then does the app ask whether to install the older stable version.

**"This app is missing its interface files"**: the installation is incomplete. Download and install it again; extract all of the portable version before opening it.

**Where are the version number and the font licenses**: both are in [Settings › About](app:settings/about/ver).
