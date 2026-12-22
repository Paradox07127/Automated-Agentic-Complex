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

**Live Load** tells you whether it helped:

| It says | Meaning |
| --- | --- |
| GPU load is normal | No need to change more. If it still feels slow, the cause is most likely something else |
| Picture quality exceeds GPU capacity; lower it in Settings › Graphics | The quality is too high. Keep lowering it |
| Other apps are using the GPU heavily; motion may stutter | Close the apps that use the GPU first |

This row also shows the current frame rate and how long the GPU takes to draw one frame. The fuller the bar, the harder the GPU works. **GPU Load** and **Memory Use** at the top of the page count the whole computer, not just her.

> [!NOTE]
> The frame rate drops to 30 by itself when: you are on battery and **Lower Frame Rate on Battery** is on; Low Power Mode is on in your system (on Windows, Battery saver); or the Mac is very hot. When the Mac overheats, it drops to 15.

## Which Graphics Quality to choose

On first start, the app picks a level for your computer: **Low** on a base M1, **Medium** on other M1s, **High** on newer Apple chips; on Windows, **High** with a dedicated graphics card and **Medium** without one.

| Level | How it looks | Good for |
| --- | --- | --- |
| Very High (Supersampling) | Smoothest hair and edges | Very strong graphics cards |
| High (Detailed shadows) | Original models and textures; shadows follow her pose | Dedicated graphics cards, newer Apple chips |
| Medium (Balanced) | A little softer; only a small shadow under her feet | Most computers |
| Low (Reduced load) | Simpler models and textures; no ground shadow, bloom or particles | Base M1 |
| Light (Minimum load) | Draws at half resolution only; edges look jagged when zoomed in | When Low still stutters |

After you change the level, the Operator reloads. It is normal for her to disappear for a few seconds.

## Common rows

| Setting | Effect | Default |
| --- | --- | --- |
| Operator Size | How big she is on the desktop, 50% to 200% | 100% |
| [Graphics Quality](app:settings/render/rnd.quality) | Sets all rows of the next section at once, except **Texture Filtering** | Chosen for your computer |
| [FPS Limit](app:settings/render/rnd.fps) | The most frames drawn per second: 120, 60, 45 or 30. Never higher than your screen's refresh rate | 60 fps |
| [Lower Frame Rate on Battery](app:settings/render/rnd.batt) | At most 30 fps on battery, and supersampling pauses too | On |

## Set each row yourself

Each row under **Custom** can be changed on its own. Once you change one, **Graphics Quality** becomes **Custom** (changing only **Texture Filtering** does not do this). To go back, choose a level again. Except for the ground shadow, changing a row here reloads the Operator.

| Setting | Effect | Mainly affects |
| --- | --- | --- |
| [Desktop Render Scale](app:settings/render/rnd.scale) | 50% to 100%. The lower, the blurrier; her size stays the same | GPU |
| [Image Enhancement](app:settings/render/rnd.aa) | Smooths jagged edges. **Supersampling SSAA** is the best and the most costly; **Temporal TAA** may leave trails in fast motion; **Spatial SMAA** costs less; you can also turn it **Off** | GPU |
| [Model Triangles](app:settings/render/rnd.detail) | Simplifies her body, hair and clothes; her face stays the same | GPU (small) |
| [Texture Resolution](app:settings/render/rnd.texLimit) | The lower, the less memory; patterns blur up close | Memory |
| [Bloom](app:settings/render/rnd.bloom) | Glowing parts get a soft halo | GPU (small) |
| [Character Particles](app:settings/render/rnd.particles) | Particles that come with outfits and motions | GPU (with particles) |
| [Ground Shadow](app:settings/render/rnd.ground) | **Contact** is a small patch under her feet; **Real-time** follows her pose; you can also turn it off | Memory |
| [Extra Lights](app:settings/render/rnd.lights) | Adds light to her face and clothes | Looks |
| [Self Shadows](app:settings/render/rnd.selfShadow) | Hair and clothes cast shadows on her | Looks |
| [Shadow Quality](app:settings/render/rnd.shadow) | 512, 1024 or 2048. The higher, the finer the shadow edges | Looks |
| [Texture Filtering](app:settings/render/rnd.texture) | Patterns stay clearer when seen at an angle. Default 4× | Not marked |
| [Sharpening](app:settings/render/rnd.sharpen) | Sharper edges. Default 0; goes back to zero when you change the level | Not marked |

In this table, "Memory" means video memory on a Windows computer with a dedicated graphics card.

If her clothing patterns look blurry, raise **Texture Resolution** first; if her edges look blurry, raise **Desktop Render Scale** first.

## Lighting, outline, depth of field and weather

Choose these rows as you like. Changing the quality level does not change them.

| Setting | Effect | Default |
| --- | --- | --- |
| [Key Light Direction](app:settings/render/rnd.lightYaw) | Drag the dot to set which side the light comes from. Double-click to go back to the front | Front |
| [Main Light Intensity](app:settings/render/rnd.lightStrength) | Below Key Light Direction, 25% to 200% | 100% |
| [Operator Outline](app:settings/render/rnd.outline) | **Soft Outline** and **Strong Outline** add a line around her, which makes her easier to see on a busy desktop | Original |
| [Depth of Field](app:settings/render/rnd.dof) | With upper body, close-up, or when zoomed in so far that her feet are out of view, blurs everything except her face | Off |
| [Weather](app:settings/render/rnd.weather) | **Rain** makes her wet, **Snow** puts snow on her. It has nothing to do with the real weather | Clear |
| [Intensity](app:settings/render/rnd.weatherLevel) | How heavy the rain or snow is. Appears only with Rain or Snow | 60% |

For the camera angle, distance and upper body, see [Full body, upper body and photos](camera.md).

## Common questions

**I changed too much**: Click **Restore This Page’s Defaults** at the bottom of the page. **Graphics Quality** goes back to **High**, and the camera in use (full body or upper body) is reset too. On a weaker computer, lower the level again after restoring.

**Live Load shows no numbers**: She is hidden, not running or reloading. The row says which one.

**I chose 120 fps but it is still 60**: Check whether your screen's refresh rate is only 60, or whether you are on battery.

**The Operator never comes back**: See [The Operator does not show](../trouble/avatar-missing.md).
