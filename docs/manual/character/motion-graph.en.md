---
id: motion-graph
group: character
title: Motion Editor
order: 5
target: {"page":"character","pane":"motion"}
related: motions, motion-generation, import-pack
---

Decide when she does which motion, and how motions connect. This is for people who want to fine-tune: **it's fine to never change anything here**, because the Operator pack has already set it up.

The most common use is to have her do [motions you imported](motions.en.md) on her own.

## Open it

1. Open [Operator › Motions](app:character/motion).
2. Click "Motion editor" to the right of the tabs. It fills the whole window.

Click the back button at the top left, or press Esc, to leave. **There is no Save button**: each change takes effect at once, and she stays on the desktop.

## Read the graph

![Motion Editor: the clip library on the left; on the canvas in the middle, triggers and stances lead to motion chains; an orange line says hard cut, and a red dashed frame says missing transition](../../images/motion-graph.webp)

Read it from left to right: when it starts → which motions she does → which pose she returns to.

| On the graph | Meaning |
| --- | --- |
| "Trigger" with a lightning bolt | When she does it, such as after being idle for a while, when clicked, or when a task is done |
| A box marked "Resident" | How she usually stands or sits |
| A row of motion boxes | A motion chain, played from start to end |
| A box with a lock | A clip that comes with the Operator. Its length and speed can't be changed; the transitions put between two clips count too |
| Orange "Hard cut" | The two poses are far apart, so she jumps when they connect |
| Red "Missing transition" | One is sitting and one is standing, and a stand-up or sit-down clip is missing in between |

"Start", "Loop" or "End" after a name is that part of the motion; motions of one name in the Operator pack are numbered.

Only one group of motions is shown at a time; switch groups in the drop-down at the top. Drag an empty spot or scroll to move the canvas; pinch, or hold ⌘ (Ctrl on Windows) and scroll, to zoom; click "Fit" to see everything. You can drag boxes apart to see better; this doesn't affect the motions. They stay where you put them; click "Tidy up" to put them back.

## Have her do a motion on her own

1. Choose a group in the drop-down at the top and click a trigger, such as "Idle tier 1".
2. On the right, under "Candidate chains", choose your motion from "Add a Same-Posture Chain Start"; it lists only the ones that really play there. You can also drag a motion from the "Clip library" on the left onto the trigger.
3. Drag the slider under it towards "Rare" or "Often"; "Normal" is in the middle. You can also click the number and type 1 to 9. The percentage next to the name counts only the motions that are on and play; one turned off under "Motion switches" says "Off". A trigger with only one chain has no slider, because it always draws that one.

A motion in the list that never plays there says "Won’t play" and why.

The triggers for patting her head, pinching her cheek, greeting and pointing at her are in the group "Clicks and entrance"; the one for showing something is in "Speaking gestures".

A trigger holds at most 64 chains. If you don't want her to do one, click delete next to it.

Triggers for chat, speech gestures and activities (such as relaxing or sleeping) are controlled by the app. When you open one, it says it can't be changed.

## Change how motions connect

Click a motion box, and its settings appear on the right:

| Setting | What it does | Who can change it |
| --- | --- | --- |
| Blend in | How long it takes to move over from the previous pose, 0 to 2 seconds | Clips you imported or generated |
| Hold | How long it stays, in seconds or loops. Only looping clips have it | Same as above |
| Replace, Insert before | Swap out this clip, or add one before it. Not for the first clip | The clips listed under "Swap or insert before", which all connect |
| Insert After | Add a clip with a similar pose after it | The clips listed under "Can follow", which all connect; the list is absent when none does |
| What starts this chain | Change how often it comes in each trigger | Triggers you can change |
| Motion switches | When off, no trigger draws it. Takes effect at once. It is the same switch as the one on the motion's row in "Library" of [Motions](motions.en.md) | Except the ones marked "Base motion, can’t be turned off" |
| Remove from graph | Takes this chain out of the triggers you can change. The motion itself stays | |

**Fill a missing transition**: click the red "Missing transition", choose one under "Matching transition clips", and click "Insert". When the gap is at the very start of a chain, you can't insert there; you can only take the chain out of the trigger, or use a trigger whose pose fits.

Click the line between two boxes to see how many centimeters the poses differ: up to 8 is smooth, over 40 jumps.

## Try it first

- **A chain**: click any of its boxes and press play on the timeline below. The "Stage preview" on the left plays it.
- **A clip**: click "Preview alone".
- **On the desktop**: click "Try on Desktop" at the top. A chain you just changed plays as it is now.

## Go back

Use "Undo" and "Redo" at the top, step by step; each step takes effect at once. You can't undo after leaving this page, but you can still:

- For triggers and Blend in, click "Reset to Default" in their settings.
- For switches, flip them back.

**To undo all connections**: click "Restore" at the top. It undoes all replace, insert and hold changes at once; how often motions come, triggers, Blend in and switches stay as they are, and imported motions are kept too. The button appears only after one of these three was changed.

> [!NOTE]
> The changes you made here stay when you install another version of the Operator pack.

## A change wasn't accepted

The app checks each change first. If it can't work, nothing is changed, and the reason shows under the button or slider; for drag and drop and "Undo", a message says why.

| Message | Meaning |
| --- | --- |
| The pose … ends in doesn’t join | One is standing and one is sitting. Add a transition in between |
| …doesn’t get back to the pose it started in, or to standing | The last clip ends in another pose. Add a clip after it that brings her back |
| …would run back into itself and never stop | Choose a clip the chain doesn’t have yet |
| …could no longer play by itself | That clip also plays alone, so it can’t become a mere part of another motion. Choose another clip |
| Game clips keep the game’s timing | Built-in clips can't change how long they hold |
| Something else just changed the Operator Pack | Motions were imported or deleted in the meantime. Make the change once more |

"Check" at the top lists missing transitions and hard cuts. The Operator pack's own ones show up too.

## Common problems

**Nothing happens when I drag**: read the message that pops up. If it says "won’t play", the reason follows; for example, a motion that starts standing can only go into a standing trigger.

**Nothing can be changed**: she isn't running, or Operators are switching.

**It says the Operator Pack has no motion graph**: this Operator pack is too old. Install a newer Operator pack.
