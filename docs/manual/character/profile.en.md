---
id: profile
group: character
title: Overview, Persona and Voice Panes
order: 6
target: {"page":"character","pane":"persona"}
related: look-and-motion, motions, voice, breeze-voice, memory
---

See her details, change her personality and way of speaking, and listen to her voice. These are in the side bar on the right of the [Operator](app:character) page, and are kept for each Operator separately.

| Side bar | What you see or change |
| --- | --- |
| [Overview](app:character) | Her details. View only |
| [Appearance](app:character/look) | Outfits and mods. See [Appearance and Appearance Mods](look-and-motion.en.md) |
| [Motions](app:character/motion) | Motions and expressions. See [Motions and Expressions](motions.en.md) |
| [Generate](app:character/generate) | Make a new motion from one sentence. See [Motion Generation](motion-generation.en.md) |
| [Voice](app:character/voice) | Preview her voice, adjust the voice style |
| [Persona](app:character/persona) | Personality, way of speaking, catchphrases |
| [Dance](app:character/mmd) | See [Dance](mmd.en.md) |
| [Mocap](app:character/mocap) | Take motions from a video. See [Video Motion Capture](motion-capture.en.md) |

## Overview

The Operator page opens on the Overview. On the left it shows:

- **What she is doing**: "On the desktop", and next to it what she does now, the same as [the icons beside her](../her/bubble.en.md) tell. Nothing is written when she does nothing in particular.
- **Operator Pack** shows her current outfit, voice style, version and disk space used. Click "···" to export, uninstall, undo the last change, or open [Manage Operators](import-pack.en.md). "Export" is unavailable for Operators made from your own models.
- **Dossier**: gender, birthday, race and so on. What the Operator pack doesn't have isn't shown.

In the middle is a live view of her. Drag to turn the camera, right-drag to pan, scroll to zoom; after you turn it, "Reset Camera" appears. After her pack is updated, [a card about the update](import-pack.en.md) takes the place of what is on the left until you click "Got It". The magnifier at the bottom left is "Hide Interface": it leaves only her. Press Esc to come back. This camera doesn't affect her on the desktop.

## Change her persona

In [Persona](app:character/persona), click an item to change it:

| Item | What it affects |
| --- | --- |
| Name | What she is called, shown everywhere in the app. Up to 16 characters; press Enter to save |
| Identity | Who she thinks she is |
| Traits | Her temper |
| Relationship | Who you are to her |
| Speech | Tone, length and phrases to avoid. One rule per line |
| Catchphrases | Which line she says on which occasion |

1. Click the text of that item and change it.
2. Click somewhere else in the right pane, such as the name of another item. "Persona saved" shows briefly and the item is marked "Changed": that's it. Clicking her view on the left doesn't count and doesn't save. To give up the change, press Esc.
3. Say something to her to try it. It takes effect from her next reply.

Changed items are marked "Changed". To undo one, click its "···" and choose "Restore Operator Pack text".

**Name**: call her by the new name and she answers to it. Her identity, traits and background story still say the original name, and she knows that is her too; the code name in the Dossier stays. An exported pack keeps the original name.

**Catchphrases**: click "Add a catchphrase". Write the line in the first box, and when to say it in the second. To change or delete one, click that line's "···". She says them only on the occasions you wrote, and most replies won't use them. Catchphrases can only be restored as a whole: "Restore Operator Pack text" removes all the ones you added and changed.

> [!NOTE]
> The persona is sent, along with your messages, to the model you chose in [AI Chat](../talk/ai-chat.en.md). Don't write passwords or the like in it.

"Addresses you as" only shows what she calls you now. Click it to go to [Memory](app:memory) and change it there; when no name is kept yet, click "Add" and write one.

### Adjust her feelings

Click "How Feelings Show" under "Traits" to open it. A change takes effect at once and leaves her mood of the moment as it is.

| Item | What it affects |
| --- | --- |
| Usual Energy | Whether she is laid-back or lively when nothing is going on |
| Easily Pleased | How much good things cheer her up |
| Easily Hurt | How much bad things bring her down |
| Recovery | How fast she gets back to her usual self; higher is faster |
| Expressiveness | How much of a good or a low mood shows on her face |
| First Reactions | The expression her face shows first on praise, criticism, a head pat, a cheek pinch or a failed task. "Up to the Operator" leaves it to her |
| Favorite Things to Do | What she does more often when she is free. It changes how often, and never stops her from doing something |

Drag a slider, or click its number and type. The mark on the track is this Operator's own value. A changed row has ↺ on its right, which resets that row; "Reset to Default" resets the whole block.

With a high "Easily Hurt" and a low "Recovery", she is in a low mood more often. For where her mood comes from, see [What she does](../her/behavior.en.md).

Changing the persona doesn't touch her [memories](../talk/memory.en.md) of you.

## Listen to her voice

[Voice](app:character/voice) has two tabs. First turn on the [Voice](app:features/plugins.voice) feature and set up a voice interface; see [Voice](../talk/voice.en.md).

**Audio Log**: click a ready-made line, such as "Morning" or "Done", to hear how she says it. You can also write your own line in the box at the top, up to 200 characters, and click "Preview". Click again while it plays to stop.

Lines marked "Cached" don't need to be synthesized again. When you use an outside voice service, the preview text is sent to it.

**Voice Style**: adjust the voice she uses. Which options are here depends on the voice interface you chose:

- With the default Breeze, change the reference audio and the emotion strength; see [Breeze Voice](../talk/breeze-voice.en.md).
- With another interface, see [Voice](../talk/voice.en.md) for what to fill in.
- **Loudness Adjustment** is there for every interface. Use it when she is quieter or louder than other Operators.

Changes are saved as you make them; click a line in "Audio Log" to hear the result. To go back, click "Reset to Default" for that group.

## Common problems

**I want her to call me something else**: change it in [Memory](app:memory), or tell her "call me Lin". Every Operator uses the name in memory; without one, the name in her package.

**It says "Cannot be empty"**: every item needs content. If you don't want your own text, use "Restore Operator Pack text".

**It says "The current Operator has no voice style"**: the Operator pack has no voice. To add one, see [Voice](../talk/voice.en.md).
