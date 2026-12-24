---
id: motions
group: character
title: Motions and Expressions
order: 4
target: {"page":"character","pane":"motion"}
related: motion-graph, motion-generation, mmd, look-and-motion
---

See which motions and expressions she has, turn off the ones you don't like, and add your own motion files. All of this is in [Operator › Motions](app:character/motion), and is kept for each Operator separately.

| Tab | What it does |
| --- | --- |
| Library | Preview, import, rename, delete |
| On / Off | Decides whether she does a motion on her own |
| Expressions | Preview her expressions |
| Generate | Make a new motion from one sentence. See [Motion Generation](motion-generation.en.md) |

When the window isn't wide enough, the tabs that don't fit go into a button such as "+1" on the far right. Click it, then choose.

The "Motion editor" on the right is an advanced feature; see [Motion Editor](motion-graph.en.md). Dance motions aren't here; they are in [Dance](mmd.en.md).

## Preview a motion

1. Click a row in "Library", and she does it once in the view on the left.
2. To see it on the desktop, click "Desktop Preview" at the bottom. When she is hidden, the button says "Show & Preview" and shows her first.

Before you click "Desktop Preview", you can choose:

- **Speed**: 0.5×, 1×, 2×.
- **Once** or **Loop**: Loop keeps going until you click "Stop". Leaving this page also stops it.

While it plays, the bottom turns into a player: you can pause and drag the progress. Speed and loop apply to this preview only and aren't saved.

When there are many motions, find a name with the search box at the top. Once you have added your own motions, you can also filter by "Built-in", "Imported" and "Generated".

## Turn off motions you don't like

1. Click "On / Off". Motions are grouped as "Talk", "Reactions", "Idle", "Interaction" and so on. Click a group name at the top to jump to it.
2. Hover over a row, and the bottom says when she does it.
3. Turn it off. One flip saves it; there is no need to click save.

She won't do this motion on her own anymore. Turn it on again to undo.

Motions marked "Required" can't be turned off: they are her base motions. You can turn off every other motion in a group.

"Motion switches" in the [Motion Editor](motion-graph.en.md) is the same switch: flip it in either place, and both change at once.

## Look at expressions

Click one under "Expressions", and she keeps that expression in the view. Click it again, or click "Stop Expression", to let go. "Light", "Medium" and "Strong" after a name are the strength.

This is only a preview. It doesn't change her usual expressions, and there are no switches here.

## Import motion files

You can import BVH, glTF, GLB, VRMA and FBX. MMD's VMD files are dances; import them in [Dance](mmd.en.md). When a file holds several motions, the window lists each with its name and length, all ticked; untick the ones you don't want.

1. In "Library", click "Import…".
2. Choose a motion file. The window shows who it is imported for.
3. For background music, click "Choose Music…" in the window; skip this if you want none.
4. Click "Import" and wait for the progress to finish. She reloads once.

When it says "Imported", you're done. Back in "Library", the new motion has the "Imported" mark.

> [!TIP]
> You can also drag a `.bvh` or `.vrma` file onto her on the desktop. Drag it together with an audio file to add music. Every motion in the file is imported, and one undo takes them all back. For other formats, use the steps above.

Imported motions play only when you click them; she won't do them on her own. To have her do one on her own, add it to a trigger in the [Motion Editor](motion-graph.en.md).

| Limit | How much |
| --- | --- |
| Length of one motion | At most 6 minutes |
| File size | BVH 64 MB; glTF, GLB, VRMA 256 MB |
| Total motions of one Operator | 192, built-in ones included |
| Background music | 256 MB per file, at most 128 per Operator |

Motions need a standard humanoid skeleton. The body follows the motion; expressions in the file move her face where it has a match, and the rest are left out, and fingers that don't match stay still.

## Rename and delete

You can only change motions you imported and motions she made.

1. In "Library", click "Select" and check motions. Built-in ones can't be checked.
2. With only one checked, you can click "Rename". Names can be up to 64 characters.
3. To delete, click "Delete selected", then confirm.

> [!WARNING]
> You can undo deleting an imported motion for 7 days, until the next change: click "···" of "Operator Pack" in [Overview](app:character). After that you must import it again. Ones she made can't be restored and must be generated again: the one under "Generate" is deleted too, and a new name changes both. She reloads once for each delete; renaming doesn't reload her.

## Common problems

**It says "The Operator view isn’t running"**: click "Restart Operator View". When she is hidden, click "Show Operator".

**Import failed**: read the reason.

| Message | What to do |
| --- | --- |
| Can’t recognize a standard humanoid bone mapping | The bone names don't match. Try another humanoid motion file |
| The file has no usable motion data | The file has only a model, no motion |
| Motion is longer than the 360-second limit | Cut it shorter first |
| The motion library is full (192) | Delete some motions you don't use |
| This motion is already imported | Find it in "Library" |
| Switching Operators or another import is running | Wait for it to finish, then try again |

**Delete failed, and it says "Other motions link to or reference this one; it can’t be deleted"**: this motion is part of another motion chain and can't be deleted.

<!-- web -->

## Format details

The steps above import one motion at a time. To learn what each format supports, see [Import External Motions](../../guides/motion-import.en.md).
