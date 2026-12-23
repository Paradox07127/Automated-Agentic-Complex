---
id: motion-graph
group: character
title: Motion Editor
order: 5
target: {"page":"character","pane":"motion"}
related: motions, motion-generation, import-pack
---

Decide when she does which motion, and how motions connect. This is for people who want to fine-tune: **it's fine to never change anything here**, because the Operator pack has already set it up.

The most common use is to have her do [motions you imported](motions.md) on her own.

## Open it

1. Open [Operator › Motions](app:character/motion).
2. Click "Motion editor" to the right of the tabs. It fills the whole window.

Click the back button at the top left, or press Esc, to leave. If you have unsaved changes, you are asked first; leaving throws them away.

## Read the graph

![Motion Editor: the clip library on the left; on the canvas in the middle, triggers and stances lead to motion chains; an orange line says hard cut, and a red dashed frame says missing transition](../../images/motion-graph.webp)

Read it from left to right: when it starts → which motions she does → which pose she returns to.

| On the graph | Meaning |
| --- | --- |
| "Trigger" with a lightning bolt | When she does it, such as after being idle for a while, when clicked, or when a task is done |
| A box marked "Resident" | How she usually stands or sits |
| A row of motion boxes | A motion chain, played from start to end |
| A box with a lock | A clip that comes with the Operator. Its length and speed can't be changed |
| Orange "Hard cut" | The two poses are far apart, so she jumps when they connect |
| Red "Missing transition" | One is sitting and one is standing, and a stand-up or sit-down clip is missing in between |

Only one group of motions is shown at a time; switch groups in the drop-down at the top. Drag an empty spot or scroll to move the canvas; pinch, or hold ⌘ (Ctrl on Windows) and scroll, to zoom; click "Fit" to see everything. You can drag boxes apart to see better; this doesn't affect the motions. They stay where you put them; click "Tidy up" to put them back.

## Have her do a motion on her own

1. Choose a group in the drop-down at the top and click a trigger, such as "Idle tier 1".
2. On the right, under "Candidate chains", choose your motion from "Add a Same-Posture Chain Start…". You can also drag a motion from the "Clip library" on the left onto the trigger.
3. Adjust the weight. The bigger the number, the more often it is drawn; the percentage is shown next to it.
4. Click "Save". When you see "Saved", it takes effect.

A trigger holds at most 64 chains and keeps at least one. If you don't want her to do one, click delete next to it. Items marked "Operator Suggestions" are motions the app thinks fit. Click "Accept" to add them, or "Ignore".

Triggers for chat, speech gestures and activities (such as relaxing or sleeping) are controlled by the app. When you open one, it says it can't be changed.

## Change how motions connect

Click a motion box, and its settings appear on the right:

| Setting | What it does | Who can change it |
| --- | --- | --- |
| Blend in | How long it takes to move over from the previous pose, 0 to 2 seconds | Clips you imported or generated |
| Hold | How long it stays, in seconds or loops. Only looping clips have it | Same as above |
| Replace, Insert before | Swap out this clip, or add one before it. Not for the first clip | All clips |
| Insert After | Add a clip with a similar pose after it | All clips |
| What starts this chain | Change its weight in each trigger | Triggers you can change |
| Motion switches | When off, no trigger draws it. Takes effect at once without saving. For a motion that is also under "On / Off" in [Motions](motions.md), it is the same switch | Except the ones marked "Required" |
| Remove from graph | Takes this chain out of the triggers you can change. The motion itself stays | |

**Fill a missing transition**: click the red "Missing transition", choose one under "Matching transition clips", and click "Insert". When the gap is at the very start of a chain, you can't insert there; you can only take the chain out of the trigger, or use a trigger whose pose fits.

Click the line between two boxes to see how many centimeters the poses differ: up to 8 is smooth, over 40 jumps.

## Try it first

- **A chain**: click any of its boxes and press play on the timeline below. The "Stage preview" on the left plays it. Unsaved changes show here.
- **A clip**: click "Preview alone".
- **On the desktop**: click "Try on Desktop" at the top. Save your changes first; only then does the desktop show them.

## Save and restore

After you click "Save", one of two things happens, depending on what you changed:

| What you changed | When saving |
| --- | --- |
| Weights, the motions in a trigger, Blend in | Takes effect at once |
| Replace, insert, how long to hold | The Operator pack must be rebuilt; you are asked first. It usually takes 1 to 2 minutes, and she leaves the desktop for a while |

Before saving, use "Undo" and "Redo" at the top to step back. After saving:

- For triggers and Blend in, click "Reset to default" in their settings, then save.
- For switches, flip them back.

**To undo everything**: click "Restore" at the top. This button appears only after a rebuild, and it is hidden while you have unsaved changes: save or undo first. It undoes all replace, insert and hold changes at once, and takes 1 to 2 minutes to rebuild. Weights, triggers, Blend in and switches stay as they are, and imported motions are kept too.

> [!WARNING]
> Changes that needed a rebuild can only be undone as a whole, not one step at a time. When you install another version of the Operator pack, replace, insert and hold changes also go back to what the Operator pack had. The import says so first.

## A change wasn't accepted

The app checks changes that need a rebuild before saving. If there is a problem, it doesn't rebuild, and "Check" opens on the right; the items marked "Refused" are the reason. Fix them and save again, or click "Undo" to step back. Weights and Blend in you changed in the same go aren't affected; they are already saved.

| Message | Meaning |
| --- | --- |
| …can’t connect without a posture break | One is standing and one is sitting. Add a transition in between |
| …can’t get back to its starting stance at the end | The last clip ends in another pose. Add a clip after it that brings her back |
| …would loop back on itself | The chain goes back to itself. Remove the repeated clip |
| Game clips keep the game’s timing | Built-in clips can't change how long they hold |
| The Operator pack changed after editing began | Motions were imported or deleted in the meantime. Discard these changes and start again |

"Check" also lists missing transitions and hard cuts. The Operator pack's own ones show up too; they don't stop you from saving.

If a message after saving says some "changes not applied", those items don't match the Operator; the others are saved. Open the matching box to see why.

## Common problems

**Nothing happens when I drag**: read the message that pops up. If it says the starting pose doesn't match, a motion that starts standing can only go into a standing trigger.

**"Save" can't be clicked**: there are no changes, or she isn't running or Operators are switching.

**It says the Operator pack has no motion graph yet**: this Operator pack is too old. Install a newer Operator pack.
