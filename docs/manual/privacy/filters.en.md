---
id: filters
group: privacy
title: Exclusion List and Redaction
order: 1
target: {"page":"features","item":"exclude"}
related: screen-awareness, screen-reading, local-data, permissions
---

Decide which apps and sites she may not look at, and what is covered before anything is sent to the model.

## Keep her away from an app or site

The list covers [Screen Awareness](../sense/screen-awareness.en.md), Read My Screen and Computer Control in background tasks. You can change it while Screen Awareness is off. [Live Desktop Collaboration](../sense/screen-live.en.md) follows only what you added yourself, not the preset entries.

1. Open [Features › Screen Awareness](app:features/exclude) and find **Excluded Apps and Sites**.
2. Choose a type, fill it in, and click **Add**.

| Type | What to fill in |
| --- | --- |
| App Name | Exactly the name the system shows, e.g. "DingTalk" |
| App ID | On a Mac, e.g. `com.tencent.xinWeChat`; on Windows, the program's file name, e.g. `wechat.exe`, or for an app from the Microsoft Store its app ID, e.g. `Microsoft.WindowsCalculator_8wekyb3d8bbwe!App` |
| Website | Only the domain, e.g. `mail.qq.com`. `qq.com` also blocks all of its subdomains |
| Window Title | Blocks any window whose title contains this word, e.g. "salary". Type plain words, in any case |

Records she already kept are not deleted by themselves. To delete them too, turn on **Also delete what’s kept** before you add.

Common password managers, WeChat, QQ, Telegram, WhatsApp, LINE, Messages, and the sites of several large banks, Alipay and PayPal are excluded for you already. DingTalk, Feishu, Slack and mail are not on the list; add them yourself if you need to. If you removed a preset entry by mistake, click **Restore Default Exclusions** to add it back. Your own entries stay as they are.

A window title marked "old form, write it again" was kept from an earlier version. Until you write it again, she sees no window at all: remove it, then add the words to block.

"Allow List Only", marked "no longer used", was kept from an earlier version too. Until you remove it she sees no window at all, so you can add what to block first. Once it is removed, she may look at everything not on the list.

## Private windows and passwords

| | Does she look? |
| --- | --- |
| Private windows | She does not read the content. In browsers where she cannot tell whether a window is private (e.g. Safari, Firefox), she does not read the content on her own either, but she notes that you used that browser and for how long. When she acts in a background task, only a window she can tell is private is left out: in Safari, Firefox and other browsers, a private window she does not recognize may be seen and its picture sent to the model |
| Password fields | Not read |

> [!WARNING]
> There are two exceptions. In [Live Desktop Collaboration](../sense/screen-live.en.md) everything visible on the screen is sent to the model, private windows and password fields included; only what you added to the list yourself is blacked out. **Live Follow** in [Video Motion Capture](../character/motion-capture.en.md) watches whichever window or screen you picked, and ignores the lists, private windows and password fields. Do not open private content during either.

## What is covered before sending

[Redact Sensitive Info Before Sending](app:settings/privacy/mask) is on by default:

| Content | Text she reads on screen or on web pages | Messages and voice transcripts you send directly |
| --- | --- | --- |
| API Keys, tokens, private keys, labeled passwords | Covered | Not covered |
| Email addresses, phone numbers | Covered | Not covered |
| Bank card numbers, ID card numbers | Covered | Not covered |
| US Social Security numbers | Covered | Not covered |

For example, the same email address is masked on a web page and sent to the model as written in a chat. The count beside the switch groups private keys and tokens with passwords and keys. It also groups card and ID numbers together. Counts reset when the background service restarts and exclude items already masked in storage.

Detection depends on the format.

- A password written as "password: abc123", or the same in Chinese, is covered. Worded another way, such as "my password is abc123", it is **not** covered.
- In a command, a password after an option such as `--password`, `--token` or `--api-key` is covered, and so is the word after such an option in a sentence. It can be missed when the password has a space in it, starts with a Chinese or Japanese character, or starts with `-`. Short options such as `-p` are **not** covered.
- Verification codes, names and addresses are **not** covered.
- Content inside pictures is not covered, including screenshots and the view during collaboration.
- What you write to Claude Code or Codex yourself, and files she opens directly with her own reading tools, do not go through it. Only text taken out of a PDF, Word, Excel or PowerPoint file you chose for her is covered.

What you write in a chat, a task or an answer goes to the model service you chose exactly as you wrote it, so she can use it. So does a phone number or email address you asked her to remember. In the title and notifications of a task, and in what she passes on to Claude Code or Codex, keys and labeled passwords are masked. Do not send her a password that service should not see.

## Counting key presses and clicks

[Count Keyboard and Mouse Activity](app:settings/privacy/keys) is on by default, also while Screen Awareness is off. It only counts key presses and changes of app, and how long ago you last pressed a key, clicked or scrolled; it never notes which key. It tells her that you are typing, so she does not walk past in front of that window. With it off, she takes you to be typing only after a minute of steady use.

## See what gets sent out

[Where Data Goes](app:settings/privacy/out) shows it as a diagram: on the left is what she reads, in the middle are redaction and the lists, on the right is the service it goes to. Gray items say **Off**. Clicking any item takes you to the setting that controls it.

When you pick another AI engine as the [Model for Background Work](app:settings/kernel/background), the diagram gets a second path that shows what goes there. That engine sorts memories and reads the screen, so both engines receive your chat and what is on the screen. While an engine is not ready, its path says **Not sent**. A model that runs on this computer says **On this computer, not sent out**.

![Where Data Goes: the left column is what is read, the middle column is redaction and the lists, the right column is the model service, the speech synthesis service, and, once turned on, the motion generation and motion capture services](../../images/data-flow.webp)

Two things are not in the app's diagram: window screenshots during Computer Control go to the model, and web search terms go to the search service, with only keys and labeled passwords covered. A link you give her and a page from the search results open at their exact address, so that site receives any number or token in it. Computer Control is off by default. Web search is allowed by default; you can turn it off in [Allow the Operator Online](app:settings/kernel/webAccess). The view in Live Desktop Collaboration goes to the Claude or ChatGPT account signed in on this computer; without one, to OpenAI with your key, or else to the chat model; that feature is off by default too.
