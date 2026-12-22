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
| [Appearance](app:character/look) | Outfits and mods. See [Appearance and Appearance Mods](look-and-motion.md) |
| [Motions](app:character/motion) | Motions and expressions. See [Motions and Expressions](motions.md) |
| [Voice](app:character/voice) | Preview her voice, adjust the voice style |
| [Persona](app:character/persona) | Personality, how she addresses you, catchphrases |
| [Dance](app:character/mmd) | See [Dance](mmd.md) |

## Overview

The Operator page opens on the Overview. On the left it shows:

- **What she is doing**: "On the desktop", and next to it her current state, such as Idle or Resting.
- **Operator Package**: the outfit she wears now, her voice, the version and the space used. Click "···" to export, uninstall, or open [Manage Operators](import-pack.md).
- **Dossier**: gender, birthday, race and so on. What the Operator pack doesn't have isn't shown.

In the middle is a live view of her. Drag to turn the camera, right-drag to pan, scroll to zoom; after you turn it, "Reset Camera" appears. The magnifier at the bottom left is "Hide Interface": it leaves only her. Press Esc to come back. This camera doesn't affect her on the desktop.

## Change her persona

In [Persona](app:character/persona), click an item to change it:

| Item | What it affects |
| --- | --- |
| Addresses you as | What she calls you |
| Identity | Who she thinks she is |
| Traits | Her temper |
| Relationship | Who you are to her |
| Speech | Tone, length and phrases to avoid. One rule per line |
| Catchphrases | Which line she says on which occasion |

1. Click the text of that item and change it.
2. Click somewhere else in the right pane, such as the pane title. "Persona saved" shows briefly and the item is marked "Changed": that's it. Clicking her view on the left doesn't count and doesn't save. To give up the change, press Esc.
3. Say something to her to try it. It takes effect from her next reply.

Changed items are marked "Changed". To undo one, click its "···" and choose "Restore package text".

**Catchphrases**: click "Add a catchphrase". Write the line in the first box, and when to say it in the second. To change or delete one, click that line's "···". She says them only on the occasions you wrote, and most replies won't use them. Catchphrases can only be restored as a whole: "Restore package text" removes all the ones you added and changed.

> [!NOTE]
> The persona is sent, along with your messages, to the model you chose in [AI Chat](../talk/ai-chat.md). Don't write passwords or the like in it.

Changing the persona doesn't touch her [memories](../talk/memory.md) of you.

## Listen to her voice

[Voice](app:character/voice) has two tabs. First turn on the [Voice](app:features/plugins.voice) feature and set up a voice interface; see [Voice](../talk/voice.md).

**Audio Log**: click a ready-made line, such as "Morning" or "Done", to hear how she says it. You can also write your own line in the box at the top, up to 200 characters, and click "Preview". Click again while it plays to stop.

Lines marked "Cached" don't need to be synthesized again. When you use an outside voice service, the preview text is sent to it.

**Voice Style**: adjust the voice she uses. Which options are here depends on the voice interface you chose:

- With the default Breeze, change the reference audio and the emotion strength; see [Breeze Voice](../talk/breeze-voice.md).
- With another interface, see [Voice](../talk/voice.md) for what to fill in.
- **Loudness Adjustment** is there for every interface. Use it when she is quieter or louder than other Operators.

After changing settings like Loudness Adjustment, click "Apply" at the bottom to save them, or "Undo" to give up the changes. Before you apply, you can switch between "Saved" and "Edited" under "Audio Log" to compare the two. Breeze's own reference audio and emotion settings don't need this; they are saved as you change them.

## Common problems

**I changed how she addresses me, but she still uses another name**: if you told her something like "call me Lin", she uses the name in [Memory](app:memory). Change it there, or tell her the new name again.

**It says "Cannot be empty"**: every item needs content. If you don't want your own text, use "Restore package text".

**It says "The current Operator has no voice"**: the Operator pack has no voice. To add one, see [Voice](../talk/voice.md).
