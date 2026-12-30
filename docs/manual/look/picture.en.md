---
id: picture
group: look
title: Picture quality, frame rate, lighting and weather
order: 1
target: {"page":"settings","group":"render","item":"rnd.quality"}
related: camera, window-play, app-look, avatar-missing
---

Set how finely and how smoothly she is drawn on the desktop, and change the lighting, outline and weather. Everything is in [Settings › Graphics](app:settings/render/rnd.quality). It applies to all Operators and is saved automatically.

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

After you change the level, the Operator reloads. It is normal for her to disappear for a few seconds.

## Common rows

| Setting | Effect | Default |
| --- | --- | --- |
| Operator Size | How big she is on the desktop, 50% to 200% | 100% |
| Ground Height | How high above the bottom of the screen she stands, kept for each Operator. Only with full body | 0 px |
| [Graphics Quality](app:settings/render/rnd.quality) | Sets all rows of the next section at once, except **Texture Filtering** | High |
| [FPS Limit](app:settings/render/rnd.fps) | The most frames drawn per second: 120, 60, 45 or 30. Never higher than your screen's refresh rate | 60 fps |
| [Lower Frame Rate on Battery](app:settings/render/rnd.batt) | At most 30 fps on battery, and supersampling pauses too | On |

## Set each row yourself

Each row under **Custom** can be changed on its own. Once you change one, **Graphics Quality** becomes **Custom** (changing only **Texture Filtering** does not do this). To go back, choose a level again. Except for the ground shadow, changing a row here reloads the Operator.

| Setting | Effect | Mainly affects |
| --- | --- | --- |
| [Desktop Render Scale](app:settings/render/rnd.scale) | 50% to 100%. The lower, the blurrier; her size stays the same. Not used with **Supersampling SSAA**, which always draws at 100% | GPU |
| [Image Enhancement](app:settings/render/rnd.aa) | Smooths jagged edges. **Supersampling SSAA** is the best and the most costly; **Temporal TAA** may leave trails in fast motion; you can also turn it **Off** | GPU |
| [Model Triangles](app:settings/render/rnd.detail) | Simplifies her body and hair; her clothes and face stay the same | GPU (small) |
| [Texture Resolution](app:settings/render/rnd.texLimit) | **Automatic (by the Operator’s size)** follows her size on the screen: smaller textures while she is small, which saves memory, and sharp ones once she is larger, without a reload. You can also keep the original ones, or at most 1024 or 512; the lower, the less memory, and patterns blur up close | Memory |
| [Bloom](app:settings/render/rnd.bloom) | Glowing parts get a soft halo | GPU (small) |
| [Operator Particles](app:settings/render/rnd.particles) | Particles that come with outfits and motions | GPU (with particles) |
| [Ground Shadow](app:settings/render/rnd.ground) | **Contact** is a small patch under her feet; **Real-time** follows her pose; you can also turn it off | Memory |
| [Extra Lights](app:settings/render/rnd.lights) | Adds light to her face and clothes. Off only takes these lights away; the main light and the overall colour stay | Looks |
| [Self Shadows](app:settings/render/rnd.selfShadow) | Hair and clothes cast shadows on her | Looks |
| [Shadow Quality](app:settings/render/rnd.shadow) | 512, 1024 or 2048. The higher, the finer the shadow edges | Looks |
| [Texture Filtering](app:settings/render/rnd.texture) | Patterns stay clearer when seen at an angle. Default 4× | Not marked |
| [Sharpening](app:settings/render/rnd.sharpen) | Sharper edges. Changes with the level: 0 on High and Very High, 35% on Medium and Low, 20% on Light | Not marked |

In this table, "Memory" means video memory on a Windows computer with a dedicated graphics card.

If her clothing patterns look blurry, set **Texture Resolution** to **Automatic** or **Original** first; if her edges look blurry, raise **Desktop Render Scale** first.

## Lighting, outline and weather

Choose these rows as you like. Changing the quality level does not change them.

| Setting | Effect | Default |
| --- | --- | --- |
| [Main Light Direction](app:settings/render/rnd.lightYaw) | Drag the dot to set which side the light comes from. Double-click to go back to the front | Front |
| [Main Light Intensity](app:settings/render/rnd.lightStrength) | How bright the light is, 25% to 200% | 100% |
| [Operator Outline](app:settings/render/rnd.outline) | **Soft Outline** and **Strong Outline** add a line around her, which makes her easier to see on a busy desktop | Default |
| [Weather](app:settings/render/rnd.weather) | **Rain** makes her wet, **Snow** puts snow on her. It has nothing to do with the real weather | Clear |

For the camera angle, distance and upper body, see [Full body, upper body and photos](camera.en.md).

## Common questions

**I changed too much**: Click **Reset to Default** at the bottom right of the page. **Graphics Quality** goes back to **High**, and the camera in use (full body or upper body) is reset too. On a weaker computer, lower the level again after restoring.

**I chose 120 fps but it is still 60**: Check whether your screen's refresh rate is only 60, or whether you are on battery.

**The Operator never comes back**: See [The Operator does not show](../trouble/avatar-missing.en.md).
