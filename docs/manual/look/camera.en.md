---
id: camera
group: look
title: Full body, upper body and photos
order: 3
target: {"page":"settings","group":"desktop","item":"beh.framing"}
related: move, wheel, picture, window-play
---

Choose whether she shows her full body or only her upper body, turn the camera to change the angle, and take a photo of her. The default is full body, from the front.

## Full body or upper body

Right-click her and choose **Framing** on the right of the wheel, then Full Body, Upper Body or 3D Window. You can also choose full or upper body in [Framing](app:settings/desktop/beh.framing).

| Option | What she does |
| --- | --- |
| Full Body (default) | Stands on the desktop, walks around and sits on windows |
| Upper Body | Fixed to the bottom edge of the screen, as if on a video call with you. She does not walk around or get out of the way, and can only be dragged left and right |
| 3D Window | Her upper body stands in a framed window that turns with the pointer and when dragged, with a background that has depth |

Full body and upper body each keep their own camera, so switching back and forth loses nothing.

## Adjust the camera right on the desktop

The most direct way, where you see the result as you go:

1. Right-click her, choose **Camera & Spot**, then **Adjust Full Body**. With upper body, it is called **Adjust Upper Body**.
2. Drag on her to turn, and scroll to zoom in and out. You can also drag the small square and the sliders in the panel, or type numbers.
3. Click **Finish**, or press Return. Press Esc or click **Cancel** to go back to how things were before you opened the panel.

![The Adjust Full Body panel: a square you can drag at the top left, Full Body, Close-Up and Reset Camera on the right, Horizontal, Vertical and Camera Zoom below, then Operator Size and Ground Height, and Cancel, Reset to Default and Finish at the bottom](../../images/camera-panel.webp)

| In the panel | What it does |
| --- | --- |
| Full Body | Goes back to a distance where you see her whole body |
| Close-Up | Zooms in to her upper body |
| Reset Camera | Angle and distance go back to the defaults. With upper body, every item in the panel goes back to its default |
| Horizontal, Vertical | Turn left and right, look up and down |
| Camera Zoom | 100% to 400%. Moves the camera closer; her size setting stays the same. Only with full body |
| Operator Size, Ground Height | How big she is on the desktop, and how high above the bottom of the screen she stands. Only with full body. See [Drag and resize her](../her/move.en.md) |
| Reset to Default | Operator Size goes back to 100% and Ground Height to 0. The camera stays. Only with full body |
| Camera Distance, Field of View, Head Height | Only with upper body. See below |
| Scale, Bottom Gap, Cover the Dock | Only with upper body. On Windows it is **Cover the Taskbar** |

If you do not want to open the panel, drag on her with the middle mouse button to turn the camera and pinch on the trackpad to zoom. The camera is saved when you let go. Without a middle button, hold {key:hk_figure} and drag. To change her size and height the same way, see [Drag and resize her](../her/move.en.md). While she dances full screen, this moves [the dance's camera](../character/mmd.en.md) instead.

## Adjust the full-body camera in Settings

Under **Camera** in [Settings › Graphics](app:settings/render/rnd.yaw), full body has these rows:

| Setting | What it does | Default |
| --- | --- | --- |
| [Camera Angle](app:settings/render/rnd.yaw) | Drag the dot: a full circle left and right, 20° up and down. Double-click to go back to the front | Front |
| [Camera Zoom](app:settings/render/rnd.zoom) | 100% to 400%. The higher, the closer | 100% |
| [Breathing Sway](app:settings/render/rnd.sway) | Once you zoom in so far that her feet are out of view, the picture floats slowly and gently | Off |
| [Auto Close-Up](app:settings/render/rnd.closeup) | When it is on, the camera moves in to her upper body as soon as you pat her head, pinch her cheek, or she speaks up on her own. It goes back by itself about 1.5 seconds after that ends. It does not move in while you drag her, or while she sits on a window, holds a window edge, steps out of the way or dances | Off |

## Adjust upper body in Settings

With upper body, **Camera** shows these rows instead:

| Setting | What it does | Default |
| --- | --- | --- |
| [Camera Angle](app:settings/render/rnd.bustYaw) | A full circle left and right, 30° up and down | Front |
| [Camera Distance](app:settings/render/rnd.bustDistance) | 50% to 300%. The lower, the closer to her face | 100% |
| [Field of View](app:settings/render/rnd.bustFov) | 20° to 60°. The higher, the wider the view and the smaller she is | 35° |
| [Head Height](app:settings/render/rnd.bustHead) | How high her head is in the picture, 40% to 75% | 62% |
| [Scale](app:settings/render/rnd.bustSize) | How big the whole upper body is, 50% to 200% | 100% |
| [Bottom Gap](app:settings/render/rnd.bustRise) | Lifts her off the bottom edge of the screen, up to 70% of the screen height | 0% |
| [Cover the Dock](app:settings/render/rnd.bustCover) | On Windows it is **Cover the Taskbar**. When on, she can reach the very bottom edge of the screen | Off |
| [Lower Edge](app:settings/render/rnd.bustEdge) | How the lower end of her body ends: **Fade** turns slowly transparent, **Cut** is a clean straight line, **Auto** cuts when she touches the bottom edge and fades when she is raised. It has no effect with **3D Window** on | Auto |
| [3D Window](app:settings/render/rnd.bustWindow) | She stands in a framed window. It turns with the pointer and when you drag it, and its background has depth | Off |
| [Window Background](app:settings/render/rnd.bustScene) | The corridor behind her. **Operator Profile** ends in her own silhouette and changes with her. **Plain Corridor** has gridded walls with a few yellow bands | Operator Profile |
| [Turning](app:settings/render/rnd.bustTurn) | How far the window and she follow the pointer, 0% to 200%. At 0% the window does not turn, and dragging does not swing it | 100% |
| [Body Sway](app:settings/render/rnd.bustBody) | When the window turns or is dragged, she turns and shifts a moment later, and her hair and clothes swing along. Off, she keeps facing ahead while the window still turns | On |
| [Reach Out of the Window](app:settings/render/rnd.bustReach) | When she reaches out, that arm passes the frame. The rest of her stays behind it. It stays in while she holds something | On |
| [Background Depth](app:settings/render/rnd.bustDepth) | How deep the corridor is, 0% to 200%. At 0% it is at its shallowest | 100% |
| [Hand Enlargement](app:settings/render/rnd.bustHand) | How big a hand outside the window grows as it comes nearer, 100% to 140% | 120% |

Both Settings and the **Adjust Upper Body** panel have a **Camera Distance** slider. With the panel open, you can also enter a percentage or scroll over her.

## Which way her body faces

[Facing](app:settings/behavior/beh.watch) turns her body, not the camera:

| Option | What she does |
| --- | --- |
| Auto (default) | Usually faces you, turns the way she walks when she moves, and turns sideways when she talks about a window |
| Facing You | Always faces you straight on, even when she walks |
| Turned 30° | Always turned slightly to the side |
| Facing Away (180°) | Always has her back to you |

## Take a photo

1. Right-click her, choose **Camera & Spot**, then **Take Photo**.
2. In the panel beside her, pick a pose and a filter. **Photo Pose** is her own pose for the camera. She holds it until you pick another or close the panel. An Operator who has none does not show it. In upper-body view, only the poses that fit in the picture are listed.
3. Pick a size. 1× is as sharp as on your screen; 2× is twice as wide and twice as high. If the graphics card cannot hold that, the photo comes out smaller, and the panel shows its real size.
4. Click the yellow shutter. When **Saved** appears, you are done. You can click **Copy** and paste it straight into the chat, or open the folder it is in.

The photo is a PNG with a transparent background: only her, no desktop. When she is on a stage, the stage is in the photo too. Photos stay on your computer, in `Agentic Complex` inside your Pictures folder. Click **Save To** to choose another folder. You can take another one right after. Press Esc to close; her pose and filter then go back to what they were.

You can also say "strike a pose" or "let me take a photo" in the chat, and she takes her photo pose for a while.

## Common questions

**I cannot click Close-Up**: Zoom in with **Camera Zoom**. The effect is the same.

**Adjust Full Body does not open**: Show her first. While she is hidden, there is no camera to adjust.

**The camera is all turned around**: Open **Adjust Full Body** or **Adjust Upper Body**, click **Reset Camera**, then click **Finish**.

**I want her to stand higher above the bottom edge, but still in full body**: That is [Ground Height](app:settings/render/look-ground). See [Move her and change her size](../her/move.en.md).
