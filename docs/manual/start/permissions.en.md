---
id: permissions
group: start
title: Features and system permissions
order: 3
target: {"page":"settings","group":"privacy","item":"perms"}
related: first-steps, filters, screen-reading, voice
---

When a feature needs a system permission, the system asks you when you turn that feature on or first use it. You never have to allow what you do not use.

## Which feature needs which permission

| Permission | Used by | What for |
| --- | --- | --- |
| Microphone & Speech Recognition | Voice, Live Desktop Collaboration | Recording what you say and turning it into text on this computer |
| Input Monitoring | Voice | Needed only when you talk with the right Option key on its own |
| Screen Recording | Read My Screen, Screen Awareness, Computer Control, Live Desktop Collaboration, Live Follow in Video Motion Capture, Watch Together (window titles only) | Seeing what a window shows |
| Accessibility | Read My Screen, Screen Awareness, Computer Control, Live Desktop Collaboration | Reading the text in a window, clicking and typing for you |
| Automation (Browser) | Screen Awareness | Knowing which website Chrome is showing |
| Automation (Terminal) | Agent Sessions, AI Chat | Running commands you confirmed in Terminal |
| Notifications | All features | Reminding you with a system notification while she is hidden or you use a full-screen app |

This table is for the Mac. On Windows there are only Microphone and Notifications; you do not need to allow anything else.

Chatting, dancing and card games need no system permission.

## Allow a permission

1. Open [Settings › Privacy & Data › System Permissions](app:settings/privacy/perms) and expand **Permissions**. Each one says which feature uses it now.
2. Click **Request Access** and allow it in the window the system shows. If there is no such button, click **Open System Settings**.
3. In the system's list, turn on Agentic Complex. If it is not in the list, click **+** below the list to add it. From macOS 27.3 System Settings calls Accessibility “System & App Protection Override”. The other page there named “Accessibility” lists only tools such as screen readers.
4. Back in the app, click **Check Again**.

When you see **Allowed**, you are done. If nothing changed, quit the app and open it again.

Windows does not show a window asking for the microphone, and its list has no separate Agentic Complex entry. If the microphone is not allowed, click **Open System Settings**, and under **Privacy & security › Microphone** turn on the three switches **Microphone access**, **Let apps access your microphone** and **Let desktop apps access your microphone**; then go back to the app and click **Check Again**.

## Turn a feature on or off

On the [Features](app:features) page, click a card and use the switch in its details on the right. Most features take effect at once. A few restart the Background Service, and their introduction says so: the restart takes a few seconds, waits for running work to finish first, and her chats and memories stay.

Before you turn a feature on, its description says which permissions it needs, whether it costs money, and where its data goes.

If you no longer want to give a permission, turn it off in system settings; only the features that use it are affected.

<!-- web -->

For the account and cost of each feature, see [Features](../../features.en.md).
