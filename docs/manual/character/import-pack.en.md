---
id: import-pack
group: character
title: Import and Manage Operator Packs
order: 2
target: {"page":"character","pane":"manage"}
tour: teach-import
related: switch-character, avatar-missing, look-and-motion
---

The app comes without Operators and has no built-in download page. Your first Operator can be an Operator Pack (`.acchar`) you import, or one made from your own model (`.vrm`, `.pmx` and more).

## Import

1. Open [Operator › Manage Operators](app:character/manage) and click "Import", or drag the files onto this page.
2. Choose the files. You can choose several at once, or the folder they are in. On Windows, to choose a folder, click "Import Folder".
3. Check what is listed, then click "Import".

The app finds out by itself what each file is:

| File | Imported as |
| --- | --- |
| `.acchar` | An Operator Pack. You can review the version, appearances, motions, expressions, voice, dossier and description |
| `.vrm`, `.pmx`, `.glb`, `.gltf`, `.fbx`, or a ZIP or folder holding them | Your own model. You can review basic details like the author and license. If the model has no name, the app fills in the file name. You can edit it |
| `.bvh`, `.vrma`, and `.glb` or `.fbx` with only motions | [Motions](motions.en.md) for the current Operator |
| `.vmd` and songs | [Dances](mmd.en.md) |
| A folder or ZIP with an appearance mod | An [appearance](look-and-motion.en.md) for the current Operator |

Once the first Operator is installed, she appears on the desktop by herself. For the ones you install later, switch to them on the [Operator](app:character) page.

## Use your own model

If a folder or ZIP contains several models, choose one under "Model File".

First choose "Import As":

- **New Operator**: a separate Operator with memories and settings of her own. With "This App" in **Motions and Lighting From** she uses the motions the app comes with: she stands, walks, turns, waves and gestures as she talks, but doesn't sit. She speaks in the app's default voice. If you choose an Operator there, she uses that Operator's motions and drawing style and has no voice. Her persona is blank either way; with an Operator chosen, turn on "Copy (name)’s Persona" or "Copy (name)’s Voice" to start with a copy of that Operator's. Later changes to one don't touch the other. If you have no other Operator, this choice isn't shown and the app's own are used.
- **Appearance**: an outfit for the Operator you choose in **Worn By**; you need an Operator who can wear it. She stays the same Operator, with the same persona, memories and voice; only her body changes. See [Appearance](look-and-motion.en.md).

Operators made from your own models can't lend their motions. The list explains why any other Operator is unavailable. The rest:

- Read the license first. If the file forbids changes, turn on "I have the right to use this model" only if you own the model or have the author's permission.
- "Spring Bones" tells you whether the app detected bones that can sway. The app tries to add missing ones. Whether hair or a skirt moves with the Operator also depends on which parts are attached to those bones.
- "Use the Model’s Own Physics" is for PMX models: hair, clothes and body sway the way the model's author set them up for MikuMikuDance. A model made from an Operator sways like that Operator in the Operator's own motions, and uses its own physics for imported dances, generated motions and motions followed from a video. Turn it off to always use the app's own sway, which takes less CPU. To change it later, click "Rebuild". Set how far they sway in [Settings › Operator](app:settings/behavior/beh.mmdSwing). With the model's own physics you can also [hold and drag](../her/touch.en.md) her hair, tail, ribbons, pendants and sleeves, but not her skirt or a part whose bone names do not tell what it is. A model imported earlier needs "Rebuild" first.
- "Clothes Can Be Pulled Off" is for adult characters only: turning it on confirms that the character is an adult. The app finds what an arm or a leg passes through, such as shoes, gloves, sleeves, socks and garters, for you to pull off with the mouse. What the model's author made a switch for comes off; some of the rest only stretches and springs back. Everything it finds, patterns painted on the skin included, has a round hand icon in "Mod Switches": lit, it can be pulled off; click it dark for what should stay on. Nothing can be pulled on Windows yet. Underwear, and clothes that would bare the body, stay as they are. It is off at first; for a model you imported earlier, click "Rebuild" to turn it on. The switch is greyed out when the model's clothes can't be told from its skin.
- What the model can show, hide, recolor or give another pattern, such as a coat, glasses or a blush, becomes "Mod Switches" on the [Operator](app:character) page. Some models have one switch for a whole set of high heels or bare feet, named like [HighHeels]: it changes the shoes, the shape of the feet and how high she stands together. The switch of the shoes alone leaves her feet as they are.
- If the model uses that Operator's own textures, turn on "Use (name)’s Original Materials" to bring its face, eyes, hair, skin and clothes closer to the original. Parts the author recolored keep their colors, and repainted parts stay as they are. The switch is greyed out when the textures don't match.
- "Not Used" lists parts the app can't bring over, such as expressions that move textures. Damaged parts of a file are skipped and listed here too; the rest is imported.

You can click "Cancel Import" during conversion. Once installation starts, you can no longer cancel. In Manage Operators, look for "Your own model". Click "Rebuild" to pick another motion source, turn the model's own physics or "Clothes Can Be Pulled Off" on or off, or convert again after an app update. One made as an appearance has "Rebuild" too: click it under "Outfits". The app keeps a copy of the model for rebuilding and removes that copy when you uninstall the Operator or delete the appearance. Keep your original file.

## The same Operator is already installed

Before importing, the app shows the installed and incoming versions. It skips identical packs. If the packs differ, you can choose whether to turn on "Replace Installed Version".

| The pack you import | Default |
| --- | --- |
| Is a newer version | Replace |
| Is an older version, or the same version with different content | Don't replace. Turn it on yourself if you want to |
| Is exactly the same | Skip |
| Would replace a damaged pack | Don't replace. Imported appearances and motions might not carry over |
| Can't take one of your appearance mods | Don't replace. Click "Choose Folder" and pick the mod's original folder to move it too. If you turn replacing on without it, the appearance waits in her wardrobe |
| Would replace an Operator you made from your own model | Don't replace. If you replace it, the original file kept for rebuilding is deleted too |

Replacing doesn't touch her memories or your chats. The persona you wrote, the motions you arranged or turned off and the reference audio you chose are kept too; what you never changed is the new version's.

After an update, a card on the right of her [Overview](app:character) says what the new version brought. Only what has to do with your changes is listed one by one:

- **Changed by you and by this version**: yours is used. Click "▶" to watch a motion, "Compare" to read both texts, and "Use New" to take the new version's; "Use New for All" takes them all. If you did not mean it, "Undo" in the notice gives yours back at once.
- **No longer in this version**: motions you adjusted, occasions you arranged, a recording you chose or the appearance she wore, which the new version lacks. If a later version has them again, your settings for them apply again.
- **New in occasions you arranged**: motions the new version added there. Click "Leave Out" for one you don't want.

If you don't like the version, click "Go Back" for the pack you had before; the card says until when. Where you clicked "Use New", your own setting does not come back with it: you set it again. Once you import something else or change an appearance, you can no longer go back. "Got It" puts the card away. If she is updated again before you click it, the card tells of both updates.

## Export and uninstall

Both are in [Manage Operators](app:character/manage).

- Click "Export" to save an Operator Pack. Operators made from your own models can be rebuilt but can't be exported. Imported [appearances](look-and-motion.en.md), motions and music are included by default. Clear the ones you want to leave out. The reference audio that came with the Operator Pack is included too. Shared [dances](mmd.en.md) and reference audio you added yourself are excluded.
- **Uninstall**: deletes the Operator pack and the appearances made for her from your own models. Her memories, her settings and the appearances and motions you imported are kept by default; when you confirm, you can choose to delete them too. Click "Select" to uninstall several at once.
- **Rebuild several**: after an app update, click "Select", tick the Operators, then click "Rebuild N Items". Your own models and the appearances you imported are rebuilt one after another with the options they were imported with. If one fails, the next goes on. "Cancel Rebuild" stops there and keeps what is done. To turn on "Clothes Can Be Pulled Off", rebuild that Operator by itself. An appearance whose original files were not kept has to be imported again.
- **Undo**: after an import, an update, an uninstall, or a change to appearances or motions, click "···" of the Operator Pack in the overview to take the last change back. The pack, appearances, motions and switches that the change replaced or deleted come back, and the switches you set since then stay, as does the appearance you chose if it is still there; motions she generated or you kept do not come back once deleted. Only the last change can be undone, until the next one and for 7 days at most; the old pack takes disk space until then, and the menu says how much. Memories you deleted with her do not come back.

## Common problems

| Message | What to do |
| --- | --- |
| No file that can be imported was found | You chose the wrong place. Find the `.acchar` file or the model file and choose it |
| The Operator Pack is damaged or in the wrong format | Download it again |
| This Operator Pack is for another version of the app | Get the pack made for your version and import it; the appearances and motions you imported for her come along. For an Operator made from your own model, update the Operator its motions come from, then click “Rebuild” in Manage Operators |
| The Operator Pack is missing files | The pack itself is incomplete. Ask the person who made it |
| The selection has several packs of the same Operator | The app selects just one pack with the highest version. To use a particular pack, select it on its own |
| The Operator is switching, or another import is still running | Wait for it to finish, then try again |
| This file holds only motions and no model | Choose a file with a model in it. To import motions, choose only that motion file |
| No installed Operator can lend this model its motions | Install an Operator pack first |

If the import worked but she isn't on the desktop, see [Operator Not Showing](../trouble/avatar-missing.en.md).
