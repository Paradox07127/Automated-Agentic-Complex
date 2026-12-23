---
id: motion-capture
group: character
title: Video Motion Capture
order: 9
plugin: motion_capture
target: {"page":"features","item":"plugins.motion_capture"}
related: mmd, motion-generation, filters
---

Have her move like the person in a video. She can follow along while a video plays, or you can choose a video and extract the motion from it to watch. This feature is off by default, and works on macOS and Windows.

It needs a motion capture component, which you install with one click in the settings. To run it on another computer, or to use high precision, deploy the mocap service yourself; the steps are in the second half of this page on the website.

## Two ways to use it

| Way | What it watches | Result |
| --- | --- | --- |
| Live Follow | A window or screen you choose | She follows the moves on the desktop right away, and can follow expressions and gaze too |
| Local Video | The first 15 seconds of a video file | A motion you watch in the in-page preview, without expressions |

> [!NOTE]
> Extracted motions can only be watched on this page. They can't be saved to the motion library or played on the desktop. For a dance she can do again and again, [import a dance](mmd.md) from MMD files.

## Turn it on and install

1. In [Features › Video Motion Capture](app:features/plugins.motion_capture), click "Turn On" and wait a few seconds; the background service restarts by itself.
2. In [Motion Capture Service](app:features/svc_mocap), the connection mode is "Built In" by default. On the "Motion Capture Component" row, click "Install".
3. Read the notes that pop up, and click "Download and Install".
4. When it's installed, click "Test" on the "Test Connection" row. When it says "Connected", you're done.

| Computer | Download | Space after install | Also needs |
| --- | --- | --- | --- |
| Mac | About 230 MB | About 500 MB | Apple silicon |
| Windows | About 1.1 GB | About 1.7 GB | NVIDIA graphics card, driver 580 or newer |

The component stays only in the app's own folder and doesn't change other software on your computer. It runs only while you use motion capture, and quits by itself after 5 minutes unused. If you don't want it anymore, click "Remove" on the same row. The pose model in it may only be used for non-commercial purposes.

If you have deployed your own mocap service, choose "Address" as the connection mode, fill it in, and click "Save". If the service has a token, paste it into [Motion Capture Service Token](app:features/mocapToken) and click "Save"; if not, leave it empty. When you change the address, fill it in again.

Only Live Follow needs a system permission: on a Mac, grant "Screen Recording" in [Settings › Privacy & Data › System Permissions](app:settings/privacy/perms). Windows needs none.

## Live Follow

> [!WARNING]
> Live Follow ignores the [Exclude List](../privacy/filters.md), and doesn't skip private windows or password fields. It keeps reading whatever window or screen you chose; this is by design. Don't open private content while she follows, and choose a window rather than a whole screen when you can. When the mocap service is on another computer, these images are sent to that computer.

1. First play the video, with the person's whole body in the picture.
2. Open [Operator › Dance](app:character/mmd), click the "Video Motion Capture" tab, and choose "Live Follow" as the "Source".
3. Choose a window or screen under "Shared Screen". If the one you want isn't there, click "Refresh".
4. Click "Start Live Follow". Each start takes a few seconds to load the model; the first time after installing, it may take about a minute.

When it says "Body locked" and "Syncing to desktop", she is following. Next to them are the frames per second and the delay.

When there are several people in the picture, she follows the one who moves the most. She switches to someone else only when that person leaves, the camera cuts away, or that person stops while someone else keeps dancing big.

> [!NOTE]
> Don't minimize the window playing the video, and don't cover it completely with other windows: the browser stops drawing the video, she can't see the person, and she goes back to her own motions. A small visible part is enough.

Click "Stop Following" to end. It also stops by itself when:

- You switch to "Dance Library", leave this page, or close the main window.
- You switch Operators, or hide her.
- You pause observing, or the computer locks or sleeps.

The images are used only to read the motion, and aren't saved. The app's own windows aren't in the list.

## Extract from a video

1. Choose "Local Video" as the "Source", and click "Choose Video…".
2. Choose a "Method", and click "Start Extraction".
3. When it's done, click "Play", and she does it once in the preview on the left. If you don't like it, change an option and click "Start Extraction" again; "Extract Again" redoes it with the same options.

Videos can be MP4, MOV, WebM, MKV or AVI, up to 256 MB. Only the first 15 seconds are used; for a later part, trim the video first.

| Method | Effect |
| --- | --- |
| Auto (default) | Uses high precision when the service has an NVIDIA graphics card and the high-precision model, otherwise fast |
| Fast (Local) | Quick. Works on both Mac and Windows |
| High-Precision GPU | More accurate. "Built In" doesn't have it: deploy the service yourself, best with an NVIDIA graphics card |

With [Developer Mode](app:settings/about/dev) on, the result also shows "Self-collisions" and "Finger distortion". Self-collisions is the number of frames where parts of the body pass into each other; smaller is better.

The app keeps only the latest 8 for you to play, and clears them when the background service restarts.

## Recognition options

| Option | Effect | Default |
| --- | --- | --- |
| 3D Fingers | Follows finger moves. When off, the hands keep a natural shape, and it's a bit faster | On |
| Expressions & Gaze | Follows expressions and gaze. Live Follow only | On |
| Anime Correction | Adjusts poses to her body shape | On |

## Cost

Motion capture uses no chat model and isn't billed per use. It only uses the computer that runs the service.

When extracting, the **whole video file** is sent to the mocap service; when following, the images of the window or screen you chose are sent. When the service is on another computer, they go to that computer. When you are neither extracting nor following, nothing is sent.

## Common problems

| Message | What to do |
| --- | --- |
| The background service isn’t connected to the mocap service | Click "Connect", and install the motion capture component, or choose another connection mode and click "Save" |
| No version of the built-in component is published for this computer yet | Click "Refresh" and try again. If there is still none, deploy the service yourself as on this page on the website, then choose "Address" to connect it |
| Can’t reach the mocap service | See whether the service is running and the address is right |
| The mocap service timed out | Use a shorter video, or choose "Fast (Local)" |
| The mocap service reports an error | The token is wrong, or the service doesn't have the method you chose. Set "Method" back to "Auto", then click "Test" |
| Couldn’t capture the screen or window | On a Mac, see whether "Screen Recording" is granted. If the window was closed or changed, click "Refresh" and choose again |
| Looking for a body | No person was found in the picture. Make the person bigger and fully visible, and don't cover the window playing the video completely |
| No shareable screens or windows found | Show her first, end "Pause Observing", then click "Refresh" |
| Analysis only | The motion is recognized but didn't reach her on the desktop. See whether she is shown |

**She follows the wrong person**: when two people overlap, she may follow the wrong one, and switches back to the one who moves the most within a few seconds. It's best to have only one person in the picture.

<!-- web -->

## Deploy the mocap service

The service's code is in the `mocap` folder of [this project's repository](https://github.com/Paradox07127/Automated-Agentic-Complex). One command installs "Fast (Local)"; the models it needs download automatically, with no login. If you use "Fast (Local)" on this computer only, you don't need to deploy anything: install the built-in motion capture component.

| Method | Used for | Hardware | Install |
| --- | --- | --- | --- |
| Fast (Local) | Live Follow and Local Video | A Mac with Apple silicon, or Windows with an NVIDIA graphics card | Automatic |
| High-Precision GPU | Local Video only | NVIDIA graphics card | Install it separately yourself |

Installing "Fast (Local)" first is enough. **With only high precision installed, Live Follow doesn't work.**

### Step 1: Download the repository

Install Git and Python 3.12, then run:

```bash
git clone https://github.com/Paradox07127/Automated-Agentic-Complex.git
cd Automated-Agentic-Complex
```

### Step 2: Run the setup script

**Mac** (takes about 2.5 GB):

```bash
python3.12 mocap/setup_mac.py ~/mocap-service
```

**Windows** (driver 580 or newer, takes about 4.5 GB, in PowerShell):

```powershell
py -3.12 mocap\setup_windows.py D:\mocap-service
```

It first lists what it will download and how much space it takes, and starts only when you type `y` (add `--yes` to skip the question). Then it sets up the runtime, downloads the code and models, and tries loading the models once. If it stops halfway, run it again; what is already installed is skipped. At the end it prints a start command. Note it down.

Among the downloaded models, the pose model may only be used for non-commercial purposes, and the other projects each have their own licenses. Read those of [InstantHMR](https://github.com/Naturalpad-studio/InstantHMR), [YOLOX](https://github.com/Megvii-BaseDetection/YOLOX) and [MediaPipe](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker) before use.

### Step 3: Start and connect

**Let the app start it**: choose "Address" as the connection mode and enter `http://127.0.0.1:48840`; open "Advanced", turn on "Local Command", and put the line the setup script printed in "Command". Don't move the repository or the deploy folder afterwards; if you do, run the setup script again and use the newly printed command.

**Start it yourself**: run the same command in a terminal, and choose "Address" as the connection mode. To check it:

```bash
curl http://127.0.0.1:48840/v1/health
```

| Answer | Meaning |
| --- | --- |
| `"ok": true` | Ready to use. `available_backends` lists the installed methods |
| `"reason": "weights_missing"` | Model files are incomplete, or in the wrong place |
| `"face_ready": false` | `face_landmarker.task` is missing, so expressions can't be followed |

**On another computer**: let the service listen only on `127.0.0.1` there, run `ssh -N -L 48840:127.0.0.1:48840 <that computer>` in a terminal on this computer and keep it open, and set the address to `http://127.0.0.1:48840`.

### Install high precision and more accurate fingers (optional)

Get these two from their projects yourself and put them in the deploy folder, with the folder names exactly as here:

| Project | Put in | Used for |
| --- | --- | --- |
| [GEM-X](https://github.com/NVlabs/GEM-X) | `GEM-X` | High-Precision GPU |
| [FAH](https://github.com/noahcao/FAH) | `FAH` | More accurate fingers in Local Video |

Put the model files in the deploy folder's `weights`:

| File | Used for |
| --- | --- |
| `gemx/body_s240000.ckpt`, `gemx/yolox_humanart.onnx`, the `soma/` folder | High-Precision GPU |
| `fah/fah/model.pt` (or `fah/fah-s/model.pt`), `sam-3d-body-dinov3/model_config.yaml` | FAH fingers |

### Add a token

The service works without a token; then anyone who can reach it can use it. To set one, write the token in a file with just one line, add `--token-file "<token file>"` at the end of the command, and fill in the same token in the app.

> [!WARNING]
> By default the service listens only on `127.0.0.1`. Don't open the port directly; to connect to another computer, use the `ssh` forward above: images from Live Follow travel unencrypted over `http://`.
