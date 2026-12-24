---
id: import-pack
group: character
title: Import and Manage Operator Packs
order: 2
target: {"page":"character","pane":"manage"}
tour: teach-import
related: switch-character, avatar-missing, look-and-motion
---

There are two ways to add an Operator: install an "Operator Pack" someone else made (file extension `.acchar`), or make one from your own model. The app comes with no Operators and has no built-in download place.

## Import

1. Open [Operator › Manage Operators](app:character/manage) and click "Import…", or drag the files onto this page.
2. Choose the files. You can choose several at once, or the folder they are in. On Windows, to choose a folder, click "Import Folder…".
3. Check what is listed, then click "Import".

The app finds out by itself what each file is:

| File | Imported as |
| --- | --- |
| `.acchar` | An Operator pack. Shows its looks, motions, voice and dossier |
| `.vrm`, `.pmx`, `.glb`, `.gltf`, `.fbx`, or a ZIP or folder holding them | Your own model. Shows the name, author and license written in the file; what isn't written there isn't shown |
| `.bvh`, `.vrma`, and `.glb` or `.fbx` with only motions | [Motions](motions.en.md) for the current Operator |
| `.vmd` and songs | [Dances](mmd.en.md) |
| A folder or ZIP with an appearance mod | An [appearance](look-and-motion.en.md) for the current Operator |

Once the first Operator is installed, she appears on the desktop by herself. For the ones you install later, switch to them on the [Operator](app:character) page.

## Use your own model

The model gets the same art style as the other Operators. Its motions and lighting come from an Operator you have already installed, so install an Operator pack first.

- **Motions and Lighting From**: the Operator you choose here lends her motions. The ones you can't choose say why.
- **I have the right to use this model**: some authors don't allow changes, or allow only personal use. Read the license first, then turn this on.
- **Not Used**: lists the parts of the model that can't be brought over, such as expressions that change materials.
- Hair and skirts sway with the settings the model brings. When the model has none, the app tries to add them; when it can't, it says "Don’t move".

Converting usually takes less than a minute, and a few minutes for large models. You can click "Cancel Import" along the way. Operators made this way are marked "Your own model" in Manage Operators. Click "Rebuild" to pick another motion source, or to convert again after an app update, without finding the original file again.

## The same Operator is already installed

Before importing, the app shows the current version and the new one. Next to each Operator is "Replace Installed Version":

| The pack you import | Default |
| --- | --- |
| Is a newer version | Replace |
| Is an older version, or the same version with different content | Don't replace. Turn it on yourself if you want to |
| Is exactly the same | Skip |
| Can't take one of your appearance mods | Don't replace. Click "Choose Folder…" and pick the mod's original folder to move it too. If you turn replacing on without it, the appearance waits in her wardrobe |
| Would replace an Operator you made from your own model | Don't replace. If you replace it, the original file kept for rebuilding is deleted too |

Replacing doesn't touch her memories or your chats.

## Export and uninstall

Both are in [Manage Operators](app:character/manage).

- **Export**: saves her as an Operator pack. Imported [appearances](look-and-motion.en.md), motions and music are listed first, all included; clear the ones you want to leave out. [Dances](mmd.en.md) are shared by all Operators and aren't in the pack. Her voice isn't exported.
- **Uninstall**: deletes the Operator pack. Her memories, her settings and the appearances and motions you imported are kept by default; when you confirm, you can choose to delete them too. Click "Select" to uninstall several at once.
- **Undo**: after an import, an update, an uninstall, or a change to appearances or motions, click "···" of the Operator Pack in the overview to take the last change back. The pack, appearances, motions and switches are as they were; motions she generated or you kept do not come back once deleted. Only the last change can be undone, until the next one and for 7 days at most; the old pack takes disk space until then, and the menu says how much. Memories you deleted with her do not come back.

## Common problems

| Message | What to do |
| --- | --- |
| No file that can be imported was found | You chose the wrong place. Find the `.acchar` file or the model file and choose it |
| The Operator Pack is damaged or in the wrong format | Download it again |
| This Operator Pack is for another version of the app | Get the pack made for your version and import it; the appearances and motions you imported for her come along. For an Operator made from your own model, update the Operator its motions come from, then click “Rebuild” in Manage Operators |
| The Operator Pack is missing files | The pack itself is incomplete. Ask the person who made it |
| The selection has several packs of the same Operator | Keep only one, then import |
| The Operator is switching, or another import is still running | Wait for it to finish, then try again |
| This file holds only motions and no model | Choose a file with a model in it. To import motions, choose only that motion file |
| No installed Operator can lend this model its motions | Install an Operator pack first |

If the import worked but she isn't on the desktop, see [Operator Not Showing](../trouble/avatar-missing.en.md).
