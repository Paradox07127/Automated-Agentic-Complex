---
id: plugins
group: tasks
title: Custom Plug-ins
order: 5
target: {"page":"features"}
related: quick-input, screen-reading, ai-chat
---

Give the Operator a few one-click questions, such as “Translate this screen” or “Make the selected text more polite”. The app comes with no plug-ins. You can make your own, or import ones made by others.

A plug-in is a set of written questions, and an imported one can add a few settings you can adjust. It is not a program, and it runs no code on your computer.

## Make one

1. Open the [Features](app:features) page and click “New plug-in…” at the top right.
2. Fill in “Name” and “Question”. The name is what you look for after typing `/`. The question is what is sent to her.
3. Under “Send with it”, choose what goes along: “Nothing”, “Selected text” or “Front window”.
4. Click “Save”. If something goes along and Read My Screen is off, the button says “Save and turn on Read My Screen”.

Once saved, it works at once. It appears under “Custom Plug-ins” on the Features page.

## Import

1. Open the [Features](app:features) page and click “Import plug-in…” at the top right.
2. Choose a `.acplugin` or `.zip` file, or the plug-in’s folder. On Windows, to choose a folder, click “Import plug-in folder…”.
3. In the install window, check what it needs.
4. Click “Install and turn on”.

Once installed, it works at once, with no restart. It appears under “Custom Plug-ins” on the Features page.

### What the install window says

| Row | Meaning |
| --- | --- |
| From | A local file, plus the author and version the plug-in gives |
| Needs | Which features must be on first. Those marked “!” are not on yet. Clicking “Install and turn on with …” turns them on for you |
| Permissions | A plug-in that looks at the screen needs Screen Recording on a Mac |
| Sends out | What is sent to the model when you use it |
| Cost | Each use takes one use of your model quota |
| Shows up in | Where you can find it |

The app works out “Sends out” from what the plug-in really uses. The plug-in author cannot change it:

| It says | When it is sent |
| --- | --- |
| Conversation | Each time you use it. When one of the two rows below is shown, this row is not listed on its own, but the question is still sent |
| The front window’s text when you use it (a screenshot if no text can be read) | At the moment you use the action. Only the front-most window is looked at: text and buttons are read first, and a screenshot is taken only when they cannot be read |
| Selected text | Same as above, but only the text you selected is sent |

> [!NOTE]
> A plug-in that uses screenshots needs [Attach Screenshots](app:features/shot) on for windows with no readable text. The install window does not remind you.

## Use

**In Quick Input**:

1. Press {key:hk_quick} to open Quick Input. If the action uses selected text, select the text first, then press {key:hk_sel}.
2. Type `/` to list all plug-in actions that are on. Keep typing to filter.
3. Choose one and press Enter. For an action that needs a line from you, type a space after the action name, write the line, then press Enter.

**In Search**: press {key:hk_cmdk}, find the action name, and press Enter. Actions that use selected text work only in Quick Input.

Her answer appears next to her as usual. Questions and answers from plug-ins are not written into her memory.

## Adjust, update and remove

On the [Features](app:features) page, click the plug-in. Its details are on the right.

| What you want | How |
| --- | --- |
| Change one you made | Click “Edit…”, make the change, then click “Save” |
| Change the settings of an imported one | Change them directly. They take effect at once. A text box is saved only after you click somewhere else |
| Stop using it for now | Turn off its switch. The settings are kept |
| Update an imported one | Import the new version again. Settings the new version still knows are kept, the rest go back to defaults, and it turns on by itself after installing |
| Remove | Click “Remove plug-in…” |

> [!WARNING]
> Removing a plug-in also deletes its settings, and this cannot be undone.

## Is it safe

Plug-ins **cannot**:

- Run programs, read or write your files, or go online by themselves.
- Let her control the computer, change settings or assign tasks. When you use a plug-in action, she has no tools at all and can only answer.
- Start by themselves. Each time, you must choose them yourself.

Plug-ins **can**:

- Send the text or a screenshot of the front-most window at the moment you press, or the text you selected, to your model. Sensitive content in screenshots is not masked.
- Decide what to ask her, and so affect how she answers.

For a plug-in from someone you do not know, read the “Sends out” row carefully before you import it.

## Common questions

| Message | What to do |
| --- | --- |
| No plug-in action is on | Make or import one first, or turn it on on the Features page |
| “…” needs a line typed after it | Write the content after the action name, then press Enter |
| “…” needs selected text | Close the input box, select the text, and press {key:hk_sel}. |
| The attached text is marked “Too long; only the beginning is kept” | At most 7900 characters are read at once. The rest is not sent to her. Select it in several parts and use the action on each |
| She says she cannot see the window | That window has no readable text. Turn on [Attach Screenshots](app:features/shot) and try again |
| The AI engine is not ready yet | Connect a model first. See [AI Chat](../talk/ai-chat.en.md) |
| Unreadable | The plug-in’s files are broken or missing. Import it again, or remove one you made and make it anew |

**Import failed**: most likely the plug-in’s manifest has an error, or the package is incomplete or too large. Ask the plug-in author to check it against the format in the second half of this page on the documentation site.

<!-- web -->

## Write your own plug-in

To add settings, put several actions in one plug-in, or give it to others, write the file yourself. Make a folder with a `plugin.json` in it, and that is a plug-in.

```json
{
  "id": "me.polite-rewrite",
  "name": "Make It Polite",
  "description": "Rewrites the selected text in the tone you want",
  "author": "me",
  "version": "1.0.0",
  "settings": [
    {
      "key": "tone",
      "kind": "select",
      "title": "Tone",
      "options": [
        { "value": "polite", "label": "Polite" },
        { "value": "formal", "label": "Formal" }
      ],
      "default": "polite"
    }
  ],
  "actions": [
    {
      "id": "rewrite",
      "title": "Rewrite selected text",
      "inputs": ["selection"],
      "prompt": "Rewrite the text I selected to sound more {tone}. Give only the rewritten text."
    }
  ]
}
```

1. Save it as `polite-rewrite/plugin.json`, in UTF-8.
2. On the Features page, click “Import plug-in…” and choose the `polite-rewrite` folder.
3. Select some text, press {key:hk_sel}, type `/`, and choose “Rewrite selected text”.

After you change the file, import it again. To give it to others, zip the folder as `.zip`, or change the extension to `.acplugin`.

### Manifest fields

| Field | Required | What to write |
| --- | --- | --- |
| `id` | Yes | `author.name`, using only lowercase letters, digits and `-`, with one dot in the middle. The first part is at most 32 characters, the second at most 48. It must not change between updates |
| `name` | Yes | The name shown |
| `actions` | Yes | 1–16 actions |
| `description` | No | A one-line introduction |
| `author`, `version` | No | Text, shown in the “From” row |
| `icon` | No | A `.png` or `.svg` in the package, up to 256 KB, as a relative path |
| `requires` | No | Built-in features that must also be on. Usually not needed: the model and Read My Screen are added by the actions automatically |
| `settings` | No | Setting rows, see below |

Text for people (name, title, description, prompt) can be one string, or split by language: `{"zh-Hans": "翻译", "en": "Translate"}`.

### Actions

| Field | What to write |
| --- | --- |
| `id` | Lowercase letters, digits and `-`, at most 32 characters, unique within the plug-in |
| `title` | The name shown in the `/` list |
| `inputs` | The content it uses. You can list several, or none |
| `prompt` | What is sent to her, at most 4000 characters. `{setting key}` is replaced with that setting’s current value |

| Value of `inputs` | What it brings |
| --- | --- |
| `screenshot` | The window attached in Quick Input. Without an attached window, the front-most window at the moment of use. Text is read first; a screenshot is used when there is no text and “Attach Screenshots” is on |
| `selection` | The selected text, at most 7900 characters |
| `typed` | The line typed after the action name, at most 8000 characters, added after `prompt` |

### Setting rows

Each row must have `key` (lowercase letters, digits and `_`, at most 32 characters), `kind`, `title` and `default`. `description` is optional.

| `kind` | Control | Also write |
| --- | --- | --- |
| `switch` | Switch | `default` is `true` or `false` |
| `select` | Drop-down | `options`: each has `value` and `label` |
| `slider` | Slider | `min`, `max`, `step` |
| `text` | Text box | At most 200 characters |

A `select` needs at least one option, and `default` must be one of the `value`s. For a `slider`, `min` must be less than `max`, and `step` must be greater than 0. Use each `key` once in a plug-in; of two alike, only the first is kept.

When this version of Agentic Complex cannot read one of the settings or actions, only that one is unusable: the plug-in’s details show “This part needs a newer Agentic Complex” beside its name, and the rest works. A plug-in with no usable action is not installed.

### Package limits

- Put `plugin.json` at the top level of the plug-in folder.
- At most 64 files, 16 MB in total.
- No shortcuts or symbolic links.
