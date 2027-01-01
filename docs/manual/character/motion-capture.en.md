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

It needs a motion capture component; the first time you turn it on, you are asked whether to install it. To run it on another computer, deploy the motion capture service yourself; the steps are in the second half of this page on the website.

## Two ways to use it

| Way | What it watches | Result |
| --- | --- | --- |
| Live Follow | A window or screen you choose | She follows the moves on the desktop right away, and can follow expressions and gaze too |
| Local Video | The first 15 seconds of a video file | A motion you can favorite and play again, without expressions |

> [!NOTE]
> An extracted motion is at most 15 seconds long, without music or expressions. For a whole dance with music, [import a dance](mmd.en.md) from MMD files.

## Turn it on and install

1. In [Features › Video Motion Capture](app:features/plugins.motion_capture), turn on the switch.
2. If the component is not installed yet, a note first says how large the download is and what computer it needs. Click "Download and Install"; once it is installed, the feature turns itself on.
3. To try it first, click "Test" on the "Test Connection" row of [Motion Capture Service](app:features/svc_mocap). When it says "Connected", you're done.

| Computer | Download | Space after install | Also needs |
| --- | --- | --- | --- |
| Mac | About 250 MB | About 580 MB | Apple silicon |
| Windows | About 1.2 GB | About 1.9 GB | NVIDIA graphics card, driver 580 or newer |

The software packages and the other models come from their publishers’ own addresses (GitHub, Google and the Python package index). The model files on Hugging Face follow [Model Download Source](app:features/voiceModelSource), which the voice models share: with “Automatic”, they come from the mirror (hf-mirror.com) when Hugging Face does not answer within 5 seconds; you can also choose one yourself. While it installs, it needs extra free space for a short time, at most as much as the download.

The component stays only in the app's own folder and doesn't change other software on your computer. It runs only while you use motion capture, and quits by itself after 5 minutes unused. If you don't want it anymore, click "Remove" on the same row. The pose model in it may only be used for non-commercial purposes.

If you run your own motion capture service, click “Use your own service address” in that note, then choose "Address", enter it and click "Save". If the service has a token, paste it into [Motion Capture Service Token](app:features/mocapToken) and click "Save". Otherwise, leave it empty. Use `https://` unless the service is on this computer, the local network, a `.local` address or Tailscale.

The app keeps your token when you select "Off" or "Built-In". It reuses the token when you return to the original address or change only the path. If the protocol, host or port changes, the app won't send the old token. Saving a new token replaces the old one. To delete it, click "Remove" next to "Token" and confirm before disconnecting.

Only Live Follow needs a system permission: on a Mac, grant "Screen Recording" in [Settings › Privacy & Data › System Permissions](app:settings/privacy/perms). Windows needs none.

## Live Follow

> [!WARNING]
> Live Follow ignores the [Exclusion List](../privacy/filters.en.md), and doesn't skip private windows or password fields. It keeps reading whatever window or screen you chose; this is by design. Don't open private content while she follows, and choose a window rather than a whole screen when you can. When the motion capture service is on another computer, these images are sent to that computer.

1. First play the video, with the person's whole body in the picture.
2. Open [Operator › Mocap](app:character/mocap), and choose "Live Follow" as the "Source".
3. Click the picture of a window or screen under "Shared Screen". If the one you want isn't there, click "Refresh".
4. Click "Start Live Follow". Each start takes a few seconds to load the model; the first time after installing, it may take about three minutes.

Once it starts, the top of the page shows the picture being read with the skeleton found in it: solid yellow for what the picture shows, dashed white for what it does not and is guessed. When it says "Person found" and "The Operator on your desktop is following", she is following. With [Developer Mode](app:settings/about/dev) on, it also shows the frames per second and the delay.

She does not drift when the camera pans, tracks or zooms; she walks when the person really takes steps, and never goes far. While she follows, she does nothing of her own.

When only the upper body is in the picture it says "Legs not in view", and she stands while her upper body follows. Legs hidden behind a table but within the picture are guessed, and may be wrong. When the arms are out of the picture, her arms stay about where they are and move only slowly. When the video is paused, she holds still too. When only the face shows, where the hands are is a guess and may be wrong.

When there are several people in the picture, she follows the one who moves the most. She switches to someone else only when that person leaves, the camera cuts away, or that person stops while someone else keeps dancing big.

> [!NOTE]
> Don't minimize the window playing the video, and don't cover it completely with other windows: the browser stops drawing the video, she can't see the person, and she goes back to her own motions. A small visible part is enough.

Nothing disturbs her while she follows a person, as [while she dances](mmd.en.md): she doesn't speak, no buttons, bubbles or status icons show beside her, and clicks go through her to the window behind. While the models load, or while nobody is in the picture, she moves and speaks as usual and you can click her; as soon as somebody appears, she follows again.

She goes on following while the main window is minimized or covered. Click "Stop Following" to end. It also stops by itself when:

- You leave this page, or close the main window.
- You switch Operators, or hide her.
- You have her [dance](mmd.en.md), or [play cards](../her/card-game.en.md) with her.
- You turn on Do Not Disturb, or the computer locks or sleeps.

The images are used only to read the motion, and aren't saved. The app's own windows aren't in the list.

## Extract from a video

1. Choose "Local Video" as the "Source", and click "Choose Video".
2. Click "Start Extraction".
3. When it's done, click "Play", and she does it once in the preview on the left. If you like it, click "Favorite", then "Go to Generate" to find it; if not, click "Extract Again".

Videos can be MP4, MOV, WebM, MKV or AVI, up to 256 MB. Only the first 15 seconds are used; for a later part, trim the video first.

An extracted motion is with the motions she makes, in [Operator › Generate](app:character/generate), marked "Taken from a video". There you can play it, favorite it, add it to the motion table or delete it. Of those you don't favorite only the latest stay: newer ones push old ones out. Favorites stay, and like favorite generated motions, she also does them when idle.

## Recognition options

| Option | Effect | Default |
| --- | --- | --- |
| 3D Fingers | Follows finger moves. When off, the hands keep a natural shape, and it's a bit faster | On |
| Expressions & Gaze | Follows expressions and gaze. Live Follow only | On |

Both are saved as soon as you change them, and a change during Live Follow applies right away. When the video stops showing a face, she keeps the last expression for half a second, then eases back to her own expression and blinks.

## Cost

Motion capture uses no chat model and isn't billed per use. It only uses the computer that runs the service.

When extracting, the **whole video file** is sent to the motion capture service; when following, the images of the window or screen you chose are sent. When the service is on another computer, they go to that computer. When you are neither extracting nor following, nothing is sent.

## Common problems

| Message | What to do |
| --- | --- |
| No motion capture service is connected | Click "Connect", and install the motion capture component, or choose another connection mode and click "Save" |
| No version of the built-in component is published for this computer yet | Click "Refresh" and try again. If there is still none, deploy the service yourself as on this page on the website, then choose "Address" to connect it |
| Can’t reach the motion capture service | See whether the service is running and whether the address and token are right |
| The motion capture service timed out | Use a shorter video |
| Unknown cause. Try again later; if it keeps failing, copy diagnostic info from Settings › About | The token may be wrong, or the service itself failed. Check the token, then click "Test" |
| No screen recording permission | Click "Open system permissions", grant "Screen Recording" in System Settings, then click "Refresh" |
| Couldn’t capture the screen or window | If the window was closed or changed, click "Refresh" and choose again |
| Looking for a person | No person was found in the picture. Make the person bigger and fully visible, and don't cover the window playing the video completely |
| Show the Operator first; End Do Not Disturb first | Live Follow doesn't work while she is hidden or Do Not Disturb is on. Show her, end Do Not Disturb, then click "Refresh" |
| No shareable screens or windows found | Open the video to follow without minimizing its window, then click "Refresh" |
| Analysis only | The motion is recognized but didn't reach her on the desktop. See whether she is shown |

**She follows the wrong person**: when two people overlap, she may follow the wrong one, and switches back to the one who moves the most within a few seconds. It's best to have only one person in the picture.

<!-- web -->

## Deploy the motion capture service

The service's code is in the `mocap` folder of [this project's repository](https://github.com/Paradox07127/Automated-Agentic-Complex). One command installs it; the models it needs download automatically, with no login. It needs a Mac with Apple silicon, or Windows with an NVIDIA graphics card. If you use it on this computer only, you don't need to deploy anything: install the built-in motion capture component.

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

**Start it yourself**: run the same command in a terminal (in PowerShell on Windows, put `& ` in front of it), and choose "Address" as the connection mode. To check it:

```bash
curl http://127.0.0.1:48840/v1/health
```

| Answer | Meaning |
| --- | --- |
| `"ok": true` | Ready to use |
| `"reason": "weights_missing"` | Model files are incomplete, or in the wrong place |
| `"face_ready": false` | `face_landmarker.task` is missing, so expressions can't be followed |

**On another computer**: let the service listen only on `127.0.0.1` there, run `ssh -N -L 48840:127.0.0.1:48840 <that computer>` in a terminal on this computer and keep it open, and set the address to `http://127.0.0.1:48840`.

### Add a token

The service works without a token; then anyone who can reach it can use it. To set one, write the token in a file with just one line, add `--token-file "<token file>"` at the end of the command, and fill in the same token in the app.

> [!WARNING]
> By default the service listens only on `127.0.0.1`. Don't open the port directly; to connect to another computer, use the `ssh` forward above: images from Live Follow travel unencrypted over `http://`.
