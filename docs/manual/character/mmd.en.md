---
id: mmd
group: character
title: Dance
order: 7
plugin: dance
target: {"page":"character","pane":"mmd"}
related: motions, motion-capture, wheel
---

Import MMD works from the web, and she dances to the music on your desktop. This feature is on by default. It runs on your computer, uses no model and costs nothing.

The switch is in [Features › Dance](app:features/plugins.dance). The Operator pack needs a 3D view to dance; Operator packs that can only chat in text can't.

## Get the files ready

| File | What it's for | Needed? |
| --- | --- | --- |
| Body motion `.vmd` | How she dances | **Required** |
| Camera `.vmd` | Camera moves and cuts | Optional |
| Lip sync `.vmd` | Mouth shapes, expressions and where the eyes look | Optional |
| Music | The whole song or its backing track. WAV, MP3, M4A, AAC, FLAC, AIF and AIFF are supported | Optional |
| Vocal | A file with the singing only, in the same formats. The app doesn't take the vocal out of a whole song | Optional |
| Stage `.pmx` | The stage behind her, in one folder or ZIP with its pictures | Optional |
| Lyrics `.lrc`, `.srt`, `.ass`, `.ssa` | Lyrics that show line by line with the music; a line and its translation show together | Optional |

You can choose files, a whole folder, or a ZIP. `.pmx` models of people aren't used; she dances with her own body.

## Import a dance

1. Open [Operator › Dance](app:character/mmd), click "Import MMD", and choose the files.
2. In the window that opens, check the "Dance Name" and tick "Body Motion". A dance for two lists two lines; each one you tick is imported as one dance.
3. Check that "Lip Sync", "Camera" and "Audio" are right. The app picks them for you first. When the music isn't among the files, click the folder icon next to it to choose one. With several dancers ticked, use "Dancer" to look at each one's own; when there are several lip-sync files you may tick more than one.
4. When the music doesn't match the motion, fill in "Music Offset": a positive number skips that many seconds at the start of the music, a negative number starts the music that many seconds later.
5. To have her dance on a stage, choose the "Stage". When the files hold just one, the app chooses it for you; click the folder icon next to it to choose another `.pmx` file, folder or ZIP. A stage that can't be read is left out, and the dance still works.
6. When the backing track and the singing are two files, tick "Vocal in a separate file" and choose the "Vocal". It has a "Vocal Offset" and a "Vocal Volume" of its own; the offset works as the music's does, and 100% is as loud as the file. When the file names say which is the backing track (off vocal, inst) and which the vocal, the app ticks and chooses for you.
7. To see the lyrics while she dances, choose the "Lyrics". Their second 0 is the start of the music file, so they move with "Music Offset". If they are still early or late, change "Lyrics Offset".
8. Click "Import".

You can also drag the `.vmd` files, along with the music, onto her on the desktop. For ZIPs and folders, use "Import MMD". Import BVH and other motion files in [Operator › Motions](app:character/motion).

### Import many dances at once

When you choose a folder, choose the one that holds many songs (ZIPs inside are opened too), or select several ZIPs together. The app matches each song's motion, lip sync, camera, stage and music by folder and lists the songs on the left of the window. Untick the ones you don't want, click a song to change its name and files on the right, then click "Import N".

When you choose a folder with more than one dance, the window has the box "Add to the list “folder name”", ticked for you: the dances go into a list of that name, or into the one you already have. Untick it to leave that out.

You can click "Stop importing" during the import; the dances already imported stay. When some dances can't be imported, the others still are, and the app says which ones were left out and why.

When some files weren't used, "Unused Files" at the bottom of the window says why for each. These can't be used for now; here is what to do:

| File | What to do |
| --- | --- |
| Light motion (`.vmd`) | Set the light yourself under "Graphics" on the Dance page |
| PMD model | Open it in PMXEditor, save it as PMX and import that |
| `.x` model | Use a PMX version of it |
| OGG music | Convert it to MP3 or WAV |

The file window opens in the folder you last chose dances from.

When it says "Imported" and the dance is in the list, it worked. She carries on as usual during the import, and can dance meanwhile.

## Make her dance

1. Click a dance in the list on the right to see it on the stage at the left first.
2. At the bottom right, choose where she dances: "Centered on Full Screen" or "In Place".
3. Click "Play on Desktop". A double click on a dance in the list plays it on the desktop too.

The small buttons at the bottom left are the play mode, the speed, the dance volume, "Countdown and stop" and "Zoom the timeline in". The speed goes from 0.25× to 2× and changes at once, also halfway through a dance.

"Countdown and stop" has two settings. "Count Down First" shows the seconds at the bottom of the desktop before she begins. "Stop After" ends the queue after that many dances, this time only.

After an import, the new dances get ready in the background for your current Operator. One that is not ready yet takes a few seconds, up to about 20, the first time she dances it; the stage shows the progress. A dance that is ready is kept, so it starts at once the next time.

| On Desktop | Effect |
| --- | --- |
| Centered on Full Screen (default) | Dances with music or a camera fill the whole screen, filmed with the dance's camera; if a dance has none, the camera goes along with her |
| In Place | She dances right where she is |

In Upper Body view, she dances full screen even if you chose "In Place", then returns to Upper Body view. Starting a dance ends live following.

A dance with a stage shows it behind her in the preview and on the full screen, not in place.

A dance with lyrics shows them at the bottom of the preview and, on the desktop, at the bottom of the screen she dances on, where clicks pass through them. When the file has a time for each word, the words change colour as they are sung. To hide them, click "···" at the right of the dance, choose "Offsets and Foot IK", and turn off "Show Lyrics".

Effect lyrics in an `.ass` or `.ssa` file show the way the file says, with its fonts, colours, positions, movement and glow, anywhere on the picture. Put the fonts it uses in the same folder as the lyrics, or in a folder named `Fonts` next to it, and the import keeps them too; fonts installed on the computer also work. For a font that can't be found the app uses its own and names it after the import. Once you have the font, choose the lyrics again in "Change Files".

She can dance without this page open too: right-click her, choose "Motions › Dances", and pick one; or choose "Play Queue" ("Continue Queue" when she stopped partway last time). Up to 7 dances are listed there, with the ones in the queue first.

### Move the camera while she dances

While she dances full screen on the desktop, hold {key:hk_figure} and use the pointer on her. In the preview on this page, no key is needed.

| To | On the desktop | In the preview |
| --- | --- | --- |
| Turn | Hold {key:hk_figure} and drag, or drag with the middle mouse button | Drag |
| Pan | Hold {key:hk_figure} and {key:hk_rise} and drag | Right-drag, or hold Shift and drag |
| Zoom | Hold {key:hk_figure} and scroll, or pinch | Scroll, or pinch |
| Reset | Hold {key:hk_figure} and double-click her | Click "Reset Camera" beside "Save This View" |

This works on a dance's own camera too, whose moves go on as usual. It lasts until the dance ends and doesn't change her everyday camera.

Below the picture is a row of buttons. "Its Own" uses the camera that comes with the dance; a dance without one doesn't show it. "Full", "Half" and "Close" switch to a camera that goes along with her and choose how much of her you see. "Front", "Side", "Back" and "Top" look at her from there. While she dances this dance on the desktop, they change the picture on the desktop.

**To keep a view**: set the framing, the angle and the distance, then click "Save This View". From then on the dance starts from there, in the preview and on the desktop. If it has a camera of its own, that camera is switched off at the same time.

"Camera", above the list, says which camera is in use. There you can also switch the dance's own camera on or off, change the "Field of View" (15° to 60°: wider makes near things larger against far ones and shows more of the background), or click "Reset to Default" to stop using the saved view.

### Change the light, bloom, outlines and colours

Click "Graphics" above the list to change the direction and strength of the main light, bloom, outlines, shadows, colour grading and the photo filter. The preview follows as you drag, and the dance goes on.

| "Only for This Dance" | What changes |
| --- | --- |
| Off (default) | How everything is drawn, the same as [Settings › Graphics](app:settings/render/rnd.lightStrength): a change in either place shows in both |
| On | This dance only. It starts as a copy of your usual graphics, is used for this dance in the preview and on the desktop, and your usual graphics come back after it |

"Reset to Default" at the bottom puts the set you are changing back to the game's look. Turn "Only for This Dance" off and the dance no longer has graphics of its own.

### The player bar on the desktop

While she dances on the desktop, a player bar sits at the bottom of the screen: pause, jump, change the volume or stop, and with several dances in a row, go to the previous or the next one. It shows for a few seconds at the start and then fades. Rest the pointer on her or on the bar's place to bring it back; it fades 2 seconds after the pointer leaves, and stays while the dance is paused. Click the speaker for an upright volume slider, and click elsewhere to close it. Click "Show Lists" at its right end to open the dance lists above the bar: change the list, search, click a dance to play it at once, or use "···" to choose "Play Next", "Add to End of Queue" or "Add to List", or to keep it in Favorites. The play mode can be changed there too. The lyrics are hidden while the lists are open.

To do without the bar, turn off "Dance Player Bar" in [Settings › Desktop](app:settings/desktop/beh.danceBar); the lyrics stay.

**To stop**: click "Stop Dancing" at the right of the player bar, click "Stop on Desktop" on this page, or click "Stop Motion" in the [Quick Wheel](../her/wheel.en.md).

## What's in the Dance Library

![Dance page: her stage at the left, the list of dances at the right, and at the bottom the playback position, the playback buttons and Play on Desktop](../../images/dance-page.webp)

Dances are shared by all Operators, and you can keep as many as you like. When there are many, use the search box, or "Sort and filter" next to it: by recently imported, name, length or recently played, or only those with or without a camera. Dances she can't do are grey; rest the pointer on one to see why.

Each line has three buttons at its right. The camera chooses whether the dance's own camera is used: click it halfway through a dance and the picture moves over smoothly. It is grey for a dance without a camera; the star keeps the dance in Favorites; "···" holds the rest, as does a right-click on the line.

| In "···" | Effect |
| --- | --- |
| Offsets and Foot IK | Opens the offsets of the music, vocal and lyrics, where the dance starts and ends, "Expression Strength" and "Foot IK" under the row |
| Change Files | Use another piece of music, or add, change or take off a separate vocal, a stage or lyrics, then click "Save". Set "Audio", "Stage" or "Lyrics" to "None" for none |
| Rename | 1 to 64 characters |
| Delete from Library | Deletes it from all Operators |

**Music and moves don't match**: open "Offsets and Foot IK" and, while she dances, click − and ＋ of "Music Offset", 0.05 seconds at a time, and hear it at once; or type a number. The larger the number, the earlier the music. It is saved by itself, without choosing the music again.

**The vocal doesn't match the backing track, or is too loud or too quiet**: change "Vocal Offset" and "Vocal Volume". With a separate vocal, a change to any of the three mixes the sound again: the preview stops for a moment and goes on from the same place; a dance on the desktop has the change the next time it plays. When the two are too loud together, both are turned down, so the sound does not distort.

**Her face moves too much**: lower "Expression Strength"; at 0% she makes none of the dance's expressions. The preview changes at once, the desktop from the next play on. A dance without a lip sync file doesn't have this setting.

**A line says "IK off"**: the file of this dance keeps the foot IK off all the way through, as most dances made by motion capture do. Leave it as it is. **When the feet jerk or slide**, change "Foot IK" from "As in File" to "Off" and see; it applies from the next time the dance plays.

> [!WARNING]
> After a delete, you can click "Undo" while the notice is shown. After that, to dance it again, import it again from the original files.

## The player at the bottom

The bar along the top of it is the playback position. When she is dancing this dance on the desktop, it follows the desktop, and dragging moves her on the desktop; otherwise it is the in-page preview. The bars on it show how loud the music is all along, and where it plays they move with it.

- Drag it to jump elsewhere. The table below has the keys that move it.
- On either side of the play button are the previous and the next dance, and one frame back and forward. Hold Shift and click one frame back or forward for the previous or the next shot.
- To go over one part: at its start click "AB", at its end click it again, and she repeats what lies between. Drag the yellow A and B to change it. Click "AB" once more to stop repeating.
- To dance only a part: right-click the bar and choose "Start the Dance Here" or "End the Dance Here". What she leaves out turns dark, and the dance plays this way from then on; you can still drag there to hear it. "Dance All of It" brings the rest back. "Starts At" and "Ends At" in "Offsets and Foot IK" are the same setting, with exact seconds.
- To remember a place: press {key:hk_dance_mark}, or right-click the bar and choose "Add a Mark Here". Click a flag to go there; right-click it to name or delete it. A dance can have 200.
- To see more detail: scroll over the bar, or press {key:hk_dance_zoom}. The zoomed bar also shows the time and how her lips and face move. Hold Shift and scroll, or swipe sideways, to move along. Press the key again for the whole song.
- Click the time to switch between time and frame numbers. A second has 30 frames.
- Click the dance's name at the left to bring the list back to it.

| Key | Effect |
| --- | --- |
| {key:hk_dance_play} | Play or pause |
| {key:hk_dance_previous}, {key:hk_dance_next} | Previous dance, next dance |
| {key:hk_dance_back}, {key:hk_dance_ahead} | Back or forward 5 seconds |
| {key:hk_dance_fine_back}, {key:hk_dance_fine_ahead} | Back or forward 1 second |
| {key:hk_dance_frame_back}, {key:hk_dance_frame_ahead} | Back or forward one frame |
| {key:hk_dance_cut_back}, {key:hk_dance_cut_ahead} | Previous shot, next shot |
| {key:hk_dance_start}, {key:hk_dance_end} | To the start, to the end |
| {key:hk_dance_part_start}, {key:hk_dance_part_end} | Set the start or the end of the part that repeats |
| {key:hk_dance_slower}, {key:hk_dance_faster} | Slower, faster |
| {key:hk_dance_mark} | Add a mark here; on a mark, delete it |
| {key:hk_dance_zoom} | Zoom the bar in, or show the whole song |
| {key:hk_dance_view_front}, {key:hk_dance_view_side}, {key:hk_dance_view_back}, {key:hk_dance_view_top} | See her from the front, the side, the back or above, without the dance's own camera |
| {key:hk_dance_view_own} | Go back to the dance's own camera |

Change any of them in [Settings › Shortcuts › Dance Page](app:settings/keys/hk_dance_play). To pause or go to the next dance from another app, record a key on that page for [Play or Pause the Dance](app:settings/keys/hk_song_toggle) and the rows after it; they have none at first.

| Play mode | After this dance |
| --- | --- |
| This Dance Only | She stops |
| In Order | The next one, until the last |
| Repeat List | The next one, and the first again after the last |
| Repeat One | This one again and again |
| Shuffle | Every dance once, then again in a new order |

## Lists and Favorites

"All" is the whole Dance Library, "Favorites" holds the ones with a star, and after them come the lists you make. Like the queue, they are shared by all Operators.

- **Make one**: click "＋" at the right and type a name. Double-click a list's name to change it; right-click it to play, duplicate or delete the list. Deleting a list keeps the dances in it.
- **Add dances**: drag them onto the list's name, or choose "Add to List" in "···". Drop them on "＋" to make a new list.
- **Select several**: hold ⌘ (Ctrl on Windows) and click them one by one, hold Shift to select a range, or press ⌘A for all. With two or more selected, what you can do with them shows above the list.
- **Change the order**: in a list of your own, drag up or down, or press ⌥ (Alt on Windows) with ↑ or ↓. Drag a list's name to move the list.
- **Undo**: after each change the notice has "Undo", or press ⌘Z.

| Key | Effect |
| --- | --- |
| ↑ ↓ | The dance above or below |
| Enter | Play this one on the desktop |
| {key:hk_dance_favorite} | Add to or remove from Favorites |
| F2 | Rename |
| Delete | Remove from this list; in "All", delete from the library, which asks you first |
| Esc | Clear the selection |

## The queue

When you play from a list, the dances of that list she can do go into the queue in the order you see. The queue is kept apart: changing it leaves the list as it was.

Click the queue button next to the search box to see it; the button says which dance is playing and how many there are. You can reorder, remove and add dances while she dances, and the one she is doing goes on. "Save as List" keeps the queue as a new list; "Clear" empties it.

To have a dance come next, choose "Play Next" in its "···": it follows once this pass is over, also while one dance repeats or only one was to play. To have it come last, choose "Add to End of Queue".

If another motion interrupts her, or you stop her, the queue stops. Right-click her on the desktop and choose "Motions › Continue Queue" to go on from the beginning of the dance she stopped at. After you quit the app, it no longer remembers where she stopped.

## While she dances

She keeps to the dance, and nothing disturbs her:

- Gaze following, head turning, click reactions and everyday motions pause. Right-clicking her still opens the Quick Wheel.
- She doesn't speak, and no buttons, bubbles or status icons show beside her, only a line with the result of what you do yourself.
- Reminders that come due and things that wait for your approval reach you as system notifications, with [Use System Notifications](app:settings/general/sysnotify) on. With it off there is only a sound, and what you have not dealt with shows beside her after the dance.
- What you tell her with Quick Input she answers in text on the [Chat](app:chat) page.

When the dance ends, she responds to what’s happening now. She won’t catch up on missed gestures or walk to the edge because a meeting started during the dance. The same goes for [following a video live](motion-capture.en.md).

## Limits

| What | At most |
| --- | --- |
| One dance | 360 seconds |
| One piece of music or vocal | 256 MB |
| One ZIP | 512 MB, 2000 files, 1 GB unpacked |
| One folder | 10,000 files |
| Space for dances that are ready | 5 GB by default. When it is full, the ones not danced for longest go first and are made ready again the next time. Change "Dance Cache Limit" in [Features › Dance](app:features/plugins.dance) |

## Common problems

| Message | What to do |
| --- | --- |
| This is not a VMD motion file, or the VMD file is incomplete | The file is broken or did not finish downloading. Download it again |
| No body motion | The files hold only camera, lip sync or music. Choose the body motion `.vmd` with them |
| The music can’t be opened | The music file is broken. Choose another, or set "Audio" to "None" to import the motion first and add music later |
| The system component that decodes music is missing | Only on some Windows computers. Install the Media Feature Pack under Optional features, restart and try again |
| Can’t read the stage | The stage's file is broken or did not finish downloading. Click "Change Files" to choose another, or set "Stage" to "None" |
| Fonts used by the lyrics weren’t found | The font is neither in the folder nor on the computer. Put the font file in the same folder as the lyrics, then choose the lyrics again in "Change Files" |
| Can’t read these lyrics, or they have no times | The file is broken, or it has the words without times. Choose an LRC, SRT or ASS file with times |
| There is no stage model (PMX) here | The files hold no stage, or only a model of a person. Unpack RAR and 7z archives first |
| The ZIP has a password | Unpack it first, then import the folder |
| Not enough disk space | Free some space, then import again |
| Motion is longer than 360 s | This line is too long and can't be ticked |
| The current Operator’s bones don’t fit this MMD motion | Switch Operators, or pick another dance |
| The archive can’t be read or has unsafe paths | Unpack it first, then import the folder |
| This motion is already imported | It is already in the Dance Library. Search for its name |

**Motion but no sound**: check the volume first. If no music was chosen when you imported this dance, click "Change Files" to add it.

**Parts of the stage are a plain colour**: a picture is missing or can't be read. After you import or change a stage, the top of the page lists which ones. Pictures in DDS or WebP format can't be drawn. If one is missing, put it back into the stage's folder, click "Change Files" and choose the stage again, this time the whole folder or ZIP rather than only the `.pmx`. A stage's effects, lights and moving parts aren't shown either.

**The Dance feature was turned off**: a dance in progress stops. The Dance Library is kept, and works again when you turn the feature back on.
