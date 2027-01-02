---
id: look-and-motion
group: character
title: Appearance and Appearance Mods
order: 3
target: {"page":"character","pane":"look"}
related: motions, profile, switch-character, import-pack
---

Change her outfit, hide one part of it, or add an appearance mod someone else made. All of this is in [Operator › Appearance](app:character/look). Changes take effect at once, are kept for each Operator separately, and stay the same the next time you open the app.

## Change outfits

Click an outfit under "Outfits", and she puts it on on the desktop. The one with a yellow frame and a check mark is what she wears now.

Outfits marked "MOD" are appearance mods you imported, and those marked "Your own model" are made from your models; the others come with the Operator pack. When the pack has only one outfit, only one is shown here.

## Draw, put away or hide the weapon

1. Right-click her to open the [Quick Wheel](../her/wheel.en.md), open "Motions › Poses" and choose "Draw Weapon". She puts it away when the motion ends.
2. To put it away sooner, choose "Put Weapon Away" in the same place.

While you play a game or she is working, she sometimes draws it on her own and stands guard for a while.

To hide the weapon, turn off "Show Weapon" under the outfits. If it isn't there, the Operator has no weapon.

## Import an appearance mod

The app reads mods in the EFMI format: a folder with a `mod.ini` in it, or a ZIP that holds one.

1. First [switch](switch-character.en.md) to the Operator the mod is for. A mod works only on its own Operator.
2. Leave a ZIP as it is. Unpack a RAR, a 7z or an archive with a password first.
3. Under "Outfits", click "Import" and choose the ZIP you downloaded, or the folder that has the `mod.ini` in it (on Windows, click "Import Folder" beside it for a folder).
4. Wait for it to finish. She reloads once, and you can't switch Operators during this time.

When it's done, she puts on the new look by herself, and "Outfits" has one more item. If the mod has switches, "Mod Switches" opens right away.

> [!NOTE]
> "Import notes" means some parts weren't used, for example a texture with no matching part. If she looks fine, you can ignore it. Click "Hide Notes" to close them; you can still see them later under this outfit.

Mods are kept on your computer, and the app keeps a copy of the mod's folder. When you install a new version of the Operator pack, the app moves them over; when you export the Operator pack, you choose whether to include them.

If an appearance says "Needs the original mod folder", click "Choose Folder" and pick its original folder to wear it again. The switches you set are still there.

## Wear your own model

Under "Outfits", click "Import" and choose a VRM, PMX, FBX or GLB model. Set "Import As" to "Appearance", then choose who wears it. For the choices and the models that work, see [Use your own model](import-pack.en.md).

She reloads once when she puts it on. She stays the same Operator, with the same persona, memories and voice. Her motions are the ones made for this body; motions you imported for her own body come back when she changes back.

After you install a new version of the Operator, or when the appearance says "Outdated" after an app update, click it and then "Rebuild".

## Adjust a mod's parts and colors

When she wears a mod with switches, there is a "Mod Switches" tab. The options are set by the mod's author and grouped into "Clothing", "Accessories", "Hair", "Colors" and "Other". Click a group name at the top to jump to it.

| To do this | Do this |
| --- | --- |
| Show or hide a part | Click its switch |
| Change a color or style | Click the one you want, or choose it from the list when there are many |
| Reset a group | Click "Reset to Default" on the right of that group |
| Reset everything | Click "Reset All" at the bottom |

There is no save button; changes are saved as you make them. When a change fails, the reason is shown and the old value comes back.

On your own model, a garment you can interact with and its switch are the same thing: changing it turns the switch off, restoring it turns the switch on. A pair of shoes counts as off once both are changed. The switch also restores a garment.

## Outfit Interaction

Hold a garment and drag it outward to change it. Return it to its place to restore it.

She notices what changes: it shows on her face, now and then she says something about it, and in a chat she can tell you what she is wearing. Turning off "Outfit Interaction" stops this.

- **Which ones**: under "Mod Switches", click the hand button in a garment's row. Lit means you can interact with it.
- **Restore the outfit**: right-click her to open the [Quick Wheel](../her/wheel.en.md), go to "Motions" and choose "Restore Outfit", or click "Restore Outfit" at the bottom of "Mod Switches". Garments you turned off with their switch stay off. An outfit with nothing to interact with has no such button.
- **Turn the feature off**: turn off "Outfit Interaction" in [Features](app:features/plugins.garment_pull). Dragging then only moves the cloth, garments without a switch return to their place, and the others show as their switch says.

## Delete an appearance

Built-in outfits can't be deleted. To delete an imported mod or your own model:

1. Click that outfit under "Outfits".
2. In the bar below it, click "Delete", then confirm.

> [!WARNING]
> The mod and the switches you set are deleted together. You can undo this for 7 days, until the next change: click "···" of "Operator Pack" in [Overview](app:character). After that they can't be restored. The mod folder on your computer isn't affected, and you can import it again.

If she is wearing it, she changes back to the default outfit.

## Common problems

**Appearance import failed**: read the reason after it.

| Message | What to do |
| --- | --- |
| This mod isn’t for the current Operator | Switch to its Operator, then import again |
| This mod is already imported | A mod with exactly the same content is imported only once. One with other content (a new version, another color) stands beside it with a number after its name; delete the old one if you no longer need it |
| Can’t tell which of the mod’s .ini files to use | Keep only the one you want to use |
| Can’t recognize this mod | This mod can't be used. Try another one |
| The mod’s model is over the import size limit | The model is too detailed. Try a simpler mod |
| The mod files are over the import size limit | One file can be at most 256 MB, the whole mod at most 1 GB |

**A button can't be clicked**: she isn't running, Operators are switching, or another import isn't finished yet.

**The hand buttons are grey**: "Outfit Interaction" is off. Turn it on in [Features](app:features/plugins.garment_pull).

**Textures look a little blurry from far away, or the lighting differs from the original**: this happens when the mod is missing some data. The import notes say so.
