---
id: move
group: her
title: Move her and change her size
order: 1
target: {"page":"settings","group":"desktop","item":"beh.stay"}
related: wheel, window-play, hide
---

The Operator stands on the bottom edge of the screen and usually walks around by herself. You can put her on any screen, or have her stay still.

## Put her somewhere else

Hold her body with the left mouse button, drag, and let go.

- While you carry her, she hangs in the air. When you let go, she drops to the bottom edge of the screen and lands with her knees bent. The higher she falls from, the deeper she crouches and the longer she takes to stand up. If you let go over the top edge of a window, she sits there.
- With several screens, just drag her across.
- Her place is saved for each Operator on each screen, and she is still there after a restart.
- When you unplug a display, change the resolution, or the Dock (on Windows, the taskbar) hides, she moves to stand on the new bottom edge.

Pressing on the top of her head counts as a [head pat](touch.en.md). To drag her by the head, hold for half a second before you move. Pressing on her hand, hair or the edge of her clothes [pulls her](touch.en.md); her hand or clothes pulled far enough lift her too.

## Make her stay still

Open [Settings › Desktop › Movement Mode](app:settings/desktop/beh.stay):

| Option | What she does |
| --- | --- |
| Free Roam (default) | Walks around by herself, keeping away from where you are typing and from pop-ups |
| Stay in Place | Stays only where you put her, and does not move out of the way |

When you right-click her, **Free Roam** under **Camera & Spot** is the same switch. When she walks around by herself, she does not step in front of the window you are using; if that window fills the screen, she does not walk around.

## How she walks

- For a longer way she turns as she sets off, walks there and turns back to you. For a few steps she walks sideways and keeps facing you.
- When you call her over, or a window or the box you type in is in her way, she runs if the way is long enough.
- On a very long way, such as to another screen, she sometimes sprints; some Operators have a sprint of their own. Some also have a walking habit of their own, which you will often see on a way that is not too short.
- [Desktop Depth](app:settings/desktop/beh.depth) is off by default, keeping her on the front line with no depth movement. Turn it on to let her walk closer and further with perspective scaling. It is not used in upper-body framing.

## Motion sounds

When she walks, turns, changes her pose or makes a gesture, her shoes, clothes and accessories make sounds. In [Settings › Operator › Motion Sounds](app:settings/behavior/beh.steps) you can turn them off. The [volume](app:settings/behavior/beh.stepsVolume) and the [floor](app:settings/behavior/beh.stepsGround), wood or concrete, are right below it. Choose the device they play on in [Sound Output](app:settings/behavior/soundOutput) on the same page.

## Make her bigger or smaller

The quick way: hold {key:hk_figure} and scroll on her. Her size is saved when you stop.

To set an exact value:

1. Right-click her, choose **Camera & Spot**, then **Adjust Full Body**.
2. Drag **Operator Size**, from 50% to 200%. Here you can also set **Ground Height**: raise it and she stands a bit further above the bottom edge of the screen; lower it and her legs go below the edge. Even at the lowest setting her upper body stays visible.
3. Click **Finish**, or press Return. Press Esc or click **Cancel** and her size, height and camera go back to how they were before you opened the panel.

You can also change both in [Settings › Graphics](app:settings/render/look-scale).

## Show only her upper body

Right-click her and choose **Framing › Upper Body**, or choose it in [Framing](app:settings/desktop/beh.framing). She is fixed to the bottom edge of the screen, as if on a video call with you:

- You can only drag her left and right. She does not walk and does not sit on windows.
- Set her size, height and angle in **Camera & Spot › Adjust Upper Body**. Turn on **Cover the Dock** (on Windows, **Cover the Taskbar**) so she can reach the very bottom edge of the screen. For what each slider does, see [Full body, upper body and photos](../look/camera.en.md).

## Adjust her without a panel

Put the pointer on her. Each change is saved when you let go:

| To | Do this |
| --- | --- |
| Turn the camera to see her from another angle | Drag with the middle mouse button. Without one, hold {key:hk_figure} and drag |
| Make her bigger or smaller | Hold {key:hk_figure} and scroll |
| Stand her higher or lower | Hold {key:hk_rise} too while you turn the camera, and drag up or down |
| Move the camera closer or further away | Pinch on the trackpad |

With only her upper body on screen, size and height change its own **Scale** and **Bottom Gap**. While she dances full screen, these move [the dance's camera](../character/mmd.en.md) instead.

To put the camera back, right-click her and choose **Reset Camera** in **Camera & Spot › Adjust Full Body**, or **Adjust Upper Body** in upper-body view.

## Common questions

**She went off the screen**: Right-click the app icon in the menu bar (on Windows, at the bottom right of the taskbar) and choose **Reset Operator Position**.

**I cannot drag her**: You cannot drag her while she dances or follows a video live, or while [click-through](click-through.en.md) is on. With cheek pinching on, pressing on her cheek pinches it; drag from another spot.

**I turned off Drag Inertia, but she still drops when I let go**: [Drag Inertia](app:settings/behavior/beh.inertia) only controls how her body swings while you drag her.
