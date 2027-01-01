---
id: picture
group: look
title: Picture quality, frame rate, visual effects and weather
order: 1
target: {"page":"settings","group":"render","item":"rnd.quality"}
related: camera, window-play, app-look, avatar-missing
---

Set how finely and how smoothly she is drawn on the desktop, change the lighting and weather, and turn effects such as outlines, highlights and color grading on or off. Everything is in [Settings › Graphics](app:settings/render/rnd.quality). It applies to all Operators and is saved automatically.

## Stuttering, heat or too much power use

Try these in order, and stop when it is better:

1. Lower [Graphics Quality](app:settings/render/rnd.quality) by one level. On a base M1, choose **Low** first; if it still stutters, choose **Light**.
2. Set [FPS Limit](app:settings/render/rnd.fps) to 45 or 30 fps.
3. When you are not looking at her, press {key:hk_hide} to hide her. Nothing is drawn while she is hidden.

**GPU Load** at the top of the page tells you whether it helped: **Normal** means no need to change more, **High** means keep lowering. It and **Memory Use** beside it count the whole computer, not just her, so another app may be the cause.

When the GPU struggles, the status icon next to her also says why:

| It says | What to do |
| --- | --- |
| Picture quality exceeds GPU capacity; lower it in Settings › Graphics | Keep lowering it |
| Other apps are using the GPU heavily; motion may stutter | Close the apps that use the GPU first |

> [!NOTE]
> With **Lower Render Scale While GPU Is Busy** on, she is drawn a little softer when the GPU cannot keep up, at the same frame rate, and becomes sharp again afterwards. It is on for Medium, Low and Light and off for High and Very High, where you can [turn it on](app:settings/render/rnd.autoScale). Light already draws at half resolution and does not go lower.
>
> The frame rate drops to 30 by itself when: you are on battery and **Lower Frame Rate on Battery** is on; Low Power Mode is on in your system (on Windows, Battery saver); or the Mac is very hot. When the Mac overheats, it drops to 15.

## Which Graphics Quality to choose

A new install starts at **High** on every computer; the app does not pick a level for yours. On a weaker computer, lower it yourself with the table below.

| Level | How it looks | Good for |
| --- | --- | --- |
| Very High (Supersampling) | Smoothest hair and edges | Very strong graphics cards |
| High (Detailed Shadows) | Original models; textures chosen by her size; shadows follow her pose | Dedicated graphics cards, newer Apple chips |
| Medium (Balanced) | A little softer; only a small shadow under her feet | Most computers |
| Low (Reduced Load) | Simpler models and textures; no ground shadow, bloom or particles | Base M1 |
| Light (Minimum Load) | Draws at half resolution only; edges look jagged when zoomed in | When Low still stutters |

After you change the level, the Operator reloads. It is normal for her to disappear for a few seconds. If she was doing a dance you played, she goes on from the same place once she is back; a dance that an external agent asked for ends.

## Common rows

| Setting | Effect | Default |
| --- | --- | --- |
| Operator Size | How big she is on the desktop, 50% to 200% | 100% |
| Ground Height | How high above the bottom of the screen she stands, kept for each Operator. Only with full body | 0 px |
| [Graphics Quality](app:settings/render/rnd.quality) | Sets all rows of the next section at once, except **Texture Filtering**, and **Rim Light Shadows** | High |
| [FPS Limit](app:settings/render/rnd.fps) | The most frames drawn per second: 120, 60, 45 or 30. Never higher than your screen's refresh rate | 60 fps |
| [Lower Frame Rate on Battery](app:settings/render/rnd.batt) | At most 30 fps on battery, and supersampling pauses too | On |

## Set each row yourself

Each row under **Custom** can be changed on its own. Once you change one, **Graphics Quality** becomes **Custom** (changing only **Texture Filtering** does not do this). To go back, choose a level again. Except for the ground shadow and sharpening, changing a row here reloads the Operator.

| Setting | Effect | Mainly affects |
| --- | --- | --- |
| [Desktop Render Scale](app:settings/render/rnd.scale) | 50% to 100%. The lower, the blurrier; her size stays the same. Not used with **Supersampling SSAA**, which always draws at 100% | GPU |
| [Lower Render Scale While GPU Is Busy](app:settings/render/rnd.autoScale) | When the GPU cannot keep up, the desktop render scale goes down step by step within a few seconds, to 85%, 70% and at the least 60%. Once the GPU has room, it comes back step by step after about ten seconds, never above your own scale. The frame rate, her size and her place stay the same; for a photo it comes back first. Not used with a desktop render scale below 65% | Not marked |
| [Image Enhancement](app:settings/render/rnd.aa) | Smooths jagged edges. **Supersampling SSAA** is the best and the most costly; **Temporal TAA** may leave trails in fast motion; you can also turn it **Off** | GPU |
| [Model Triangles](app:settings/render/rnd.detail) | Which model her body, hair and clothes use; her face and eyes stay the same. **Lower** draws them with about half the triangles, **Much lower** with a quarter and **Lowest** with a tenth; with the last two, simpler hair and pleats show without a closer look. The Low and Light tiers use **Lower**. Clothes a mod hides a part of, imported models and imported outfits always use the original model | GPU (small) |
| [Texture Resolution](app:settings/render/rnd.texLimit) | **Automatic (by the Operator’s size)** follows her size on the screen: smaller textures while she is small, which saves memory, and sharp ones once she is larger, without a reload. You can also keep the original ones, or at most 1024 or 512; the lower, the less memory, and patterns blur up close | Memory |
| [Bloom](app:settings/render/rnd.bloom) | Glowing parts get a soft halo | GPU (small) |
| [Operator Particles](app:settings/render/rnd.particles) | Particles that come with outfits and motions | GPU (with particles) |
| [Ground Shadow](app:settings/render/rnd.ground) | **Contact** is a small patch under her feet; **Real-time** follows her pose; you can also turn it off | Memory |
| [Shadow Quality](app:settings/render/rnd.shadow) | 512, 1024 or 2048. The higher, the finer the shadow edges | Looks |
| [Texture Filtering](app:settings/render/rnd.texture) | Patterns stay clearer when seen at an angle. Default 4× | Not marked |
| [Sharpening](app:settings/render/rnd.sharpen) | Sharper edges. Changes with the level: 0 on High and Very High, 35% on Medium and Low, 20% on Light | Not marked |

In this table, "Memory" means video memory on a Windows computer with a dedicated graphics card.

If her clothing patterns look blurry, set **Texture Resolution** to **Automatic** or **Original** first; if her edges look blurry, raise **Desktop Render Scale** first. If they are blurry only while the GPU is busy, that is **Lower Render Scale While GPU Is Busy**; turn it off if you do not want it.

## Visual effects

By default she is drawn as she looks in the game. If you do not like one of the effects, turn it off here, or make it weaker or stronger. The desktop, the preview on the Operator page and the outfit pictures change together, at once and without a reload. Of these rows, changing the quality level only changes **Rim Light Shadows**.

For every strength, 100% is the game's look, and the slider can stop at any value.

**Graphics** on the Dance page has some of these rows too, and they are the same settings. Turn on **Only for This Dance** there to give one dance a set of its own: see [Dance](../character/mmd.en.md).

| Setting | Effect | Range |
| --- | --- | --- |
| [Outlines](app:settings/render/rnd.line) | The dark lines around her face, hair and clothes | On or off |
| [Outline Width](app:settings/render/rnd.lineWidth) | How thick the lines are. Not used while **Outlines** is off | 50% to 200% |
| [Outer Border](app:settings/render/rnd.outline) | **Soft** and **Strong** add a border around her, which makes her easier to see on a busy desktop. **None** by default | One of three |
| [Highlights](app:settings/render/rnd.highlight) | Bright glints on hair, metal and leather. At 0%, metal becomes very dark | 0% to 200% |
| [Eye Glints](app:settings/render/rnd.eyeHighlight) | How bright the reflections in her eyes are; **Highlights** does not change them. At 0% the reflected light is gone and only faint white spots stay | 0% to 200% |
| [Rim Light](app:settings/render/rnd.rim) | The edge of her body lit by lights from behind. Not used while **Extra Lights** is off | 0% to 200% |
| [Rim Light Shadows](app:settings/render/rnd.rimShadow) | The rim light does not reach the places her body blocks. Only some Operators have such lights. Not used while **Extra Lights** is off or **Rim Light** is at 0%. The quality levels **Low** and **Light** turn it off, which saves the graphics card some work | On or off |
| [Extra Lights](app:settings/render/rnd.lights) | Adds light to her face and clothes. Off only takes away these lights and the rim light; the main light and the overall colour stay | On or off |
| [Shade Color](app:settings/render/rnd.shadeColor) | The colour of the darker areas. At 0% they only get darker, without a colour | 0% to 200% |
| [Shade Brightness](app:settings/render/rnd.shade) | How bright the darker areas are. The reflections on clothes and metal change with it | 50% to 200% |
| [Self Shadows](app:settings/render/rnd.selfShadow) | Hair and clothes cast shadows on her | On or off |
| [Hair and Eye Shadows](app:settings/render/rnd.faceShadow) | The shadows of her hair on her face and of her eyelids on her eyes | On or off |
| [Shade at the Feet](app:settings/render/rnd.footShade) | On the Operator page, the floor near her legs and feet is darker, so she looks as if she really stands on it. The desktop does not have this floor, so nothing changes there | On or off |
| [Color Grading](app:settings/render/rnd.grading) | How vivid the colours and how deep the shadows are | 0% to 200% |
| [Glowing Parts](app:settings/render/rnd.emission) | How bright the parts of her clothes and weapons that light up by themselves are, such as light strips and burning hems. At 0% they are dark. The halos and ribbons of light that a full-potential outfit adds, and the light effects of a few weapons and props, do not change. An Operator without such parts looks the same | 0% to 200% |
| [Bloom Strength](app:settings/render/rnd.glow) | How strong the soft glow around bright areas is. Not used while **Bloom** is off | 0% to 200% |
| [Dissolve Effects](app:settings/render/rnd.materialEffects) | When she comes to the desktop, or you switch Operators, she appears under a light, and when she leaves she dissolves from head to feet. A weapon she takes out takes shape bit by bit behind an edge of light, with shards around it; in some motions, parts of her outfit come and go the same way. Off, none of these effects show. When you hide her with the shortcut, or she hides for a recording or a meeting, she is always gone at once | On or off |
| [Photo Filter](app:settings/render/rnd.filter) | A filter from the game's photo mode, over her, the dance stage and the card table; the desktop keeps its colours. The outfit pictures have none | Pick from the list, **None** by default |

To put them all back, click **Restore the Game's Look** at the right of this group's title. It changes only this group, and you can undo it at once.

A model you imported yourself has most of these effects only if it borrows an Operator's drawing style. Otherwise those rows are greyed out and say why. **Outlines**, **Outer Border** and **Photo Filter** still work.

## Lighting and weather

Choose these rows as you like. Changing the quality level does not change them.

| Setting | Effect | Default |
| --- | --- | --- |
| [Main Light Direction](app:settings/render/rnd.lightYaw) | Drag the dot to set which side the light comes from. Double-click to go back to the front | Front |
| [Main Light Intensity](app:settings/render/rnd.lightStrength) | How bright the light is, 25% to 200% | 100% |
| [Outdoor Light](app:settings/render/rnd.outfield) | The light of the game's world map instead of the Operator page's. **Main Light Direction** and **Main Light Intensity** still work | Off |
| [Outdoor Light Follows the Time of Day](app:settings/render/rnd.outfieldClock) | By this computer's time, the light's colour and height change slowly through morning, noon, evening and night. Off keeps the noon light | Off |
| [Weather](app:settings/render/rnd.weather) | **Rain** makes her wet, **Snow** puts snow on her. It has nothing to do with the real weather | Clear |

The outdoor light has no extra lights, no rim light and no colour in the shade, so **Extra Lights**, **Rim Light** and **Shade Color** are greyed out while it is on. **Outdoor Light Follows the Time of Day** looks only at the computer's clock: no location and no internet. An imported model that does not borrow an Operator's drawing style cannot use the outdoor light.

For the camera angle, distance and upper body, see [Full body, upper body and photos](camera.en.md).

## Common questions

**I changed too much**: Click **Reset to Default** at the bottom right of the page. **Graphics Quality** goes back to **High**, and the camera in use (full body or upper body) is reset too. On a weaker computer, lower the level again after restoring.

**I chose 120 fps but it is still 60**: Check whether your screen's refresh rate is only 60, or whether you are on battery.

**The Operator never comes back**: See [The Operator does not show](../trouble/avatar-missing.en.md).
