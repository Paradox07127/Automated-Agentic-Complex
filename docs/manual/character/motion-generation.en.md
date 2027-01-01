---
id: motion-generation
group: character
title: Motion Generation
order: 8
plugin: motion_generation
target: {"page":"features","item":"plugins.motion_generation"}
related: motions, motion-graph, motion-capture
---

Write one sentence to make a new motion for her, such as "wave happily, then spin around". This feature is off by default, and works on macOS and Windows.

It needs a motion generation component; the first time you turn it on, you are asked whether to install it. To run it on another computer, deploy the motion generation service yourself; the steps are in the second half of this page on the website.

## Turn it on and install

1. In [Features › Motion Generation](app:features/plugins.motion_generation), turn on the switch.
2. If the component is not installed yet, a note first says how large the download is and what computer it needs. Click "Download and Install"; once it is installed, the feature turns itself on.
3. To try it first, click "Test Connection" in [Motion Generation Service](app:features/svc_motion). It really generates a short motion. When you see "Passed" and the generation time, you're done. The first time takes longer, as the models must load.

| Computer | Requirements |
| --- | --- |
| Mac | Apple silicon |
| Windows | NVIDIA graphics card, driver 580 or newer |

You can pick one of three motion models. When you change it, each one shows how long 4 seconds of motion take, how much memory it uses (graphics memory on Windows) and how much it downloads:

| Motion model | What it's like |
| --- | --- |
| ARDY | The fastest and the lightest; it can follow a route across the desktop; reads Chinese, Japanese and English |
| HY-Motion 1.0 Lite | Slower than ARDY and uses more memory; reads Chinese and English |
| HY-Motion 1.0 | The slowest of the three and uses the most memory; reads Chinese and English |

The first time you turn the feature on, ARDY is installed. To change it, click "Change" on the "Motion Model" row. A model that's already installed is used at once; another one is downloaded first. You can remove an HY-Motion model you don't use on its own row.

> [!NOTE]
> HY-Motion is from Tencent. Its license doesn't cover the EU, the UK or South Korea, so it can't be used there, and the motions it makes can't be used to train other models. It can't follow a route: walks across the desktop keep using the original walking motions.

The download size and the space it takes are shown when you install. The software packages come from their publishers’ own addresses (GitHub, PyTorch and the Python package index). The model files on Hugging Face follow [Model Download Source](app:features/voiceModelSource), which the voice models share: with “Automatic”, they come from the mirror (hf-mirror.com) when Hugging Face does not answer within 5 seconds; you can also choose one yourself. The download is large, so check your network and disk space first; while it installs, it needs extra free space for a short time, at most as much as the download. You can click "Cancel" while it downloads. If it doesn't install, the row says why; click "Install" to try again, and what was downloaded is not downloaded again.

The component stays only in the app's own folder and doesn't change other software on your computer. If you don't want it anymore, click "Remove" on the same row. ARDY, the model that makes the motions, is from NVIDIA and is used under the NVIDIA Open Model Agreement; the model that reads the text is one we trained from a Jina AI model, and is used under CC BY-NC 4.0, for non-commercial use only.

If you run your own motion generation service, click “Use your own service address” in that note, then choose "Address", enter it and click "Save". Paste the service's token into [Motion Generation Service Token](app:features/motionToken) and click "Save". Use `https://` unless the service is on this computer, the local network, a `.local` address or Tailscale.

The app keeps your token when you select "Off" or "Built-In". It reuses the token when you return to the original address or change only the path. If the protocol, host or port changes, the app won't send the old token. Saving a new token replaces the old one. To delete it, click "Remove" next to "Token" and confirm before disconnecting.

> [!NOTE]
> Generating motions isn't billed per use and doesn't use your chat model's quota. With the built-in component, the descriptions you write are handled only on this computer; when the service runs on another computer, they are sent to that computer.

## Generate a motion

1. Open [Operator › Generate](app:character/generate). While the feature is off, this cell on the right has a lock; its page says how to turn it on.
2. Describe the motion in Chinese, Japanese or English, in up to 300 characters, and click "Generate".
3. When it's ready, the preview on the left plays it once. If you don't like it, change the description, or click "Regenerate".
4. To see her do it on the desktop, click "Desktop Preview" at the bottom.

Each generation makes about 4 seconds of motion. The service has at most 30 seconds to make it; past that, it fails. It takes longer when the service must start first.

Being specific works better: say which hand and which direction. Describe one motion at a time: it often gets an order wrong and cannot count. English descriptions are more exact than Chinese and Japanese ones: for a full turn write "does one full twirl on the spot"; the Chinese for "turns once around" mostly gives half a turn.

## Keep the ones you like

All generated motions are under "Operator’s Motions" below. Click one to see it again; its keys, such as favorite and rename, then show below it.

- **Recent**: keeps only the newest 10. Beyond that, the oldest are deleted first.
- **Favorites**: click the star icon to keep one, up to 200.
- **Add to Library**: only for favorites. Once added, it sits with her other motions and can be used in the motion editor, and its line says "In the motion library". A motion that walks can be added too: she really walks across the desktop, and skips it when there is no room beside her.
- **Add to…**: has her do it on her own. It is added to the Library first if it isn't there yet; then you choose its occasion in the [Motion Editor](motion-graph.en.md).
- **Imported**: motions you imported are listed here too, except dances. Click one to see it in "Library".
- Click "Rename" to rename one, or the delete icon to delete it after you confirm. Deleting can't be undone. For one in the motion library, both places change together.

> [!WARNING]
> Motions in "Recent" are deleted automatically. Add the ones you like to favorites right away.

## Adjust the result

These three rows are under [Features › Motion Generation](app:features/plugins.motion_generation). They also apply to the motions she makes while chatting:

| Setting | When you raise it |
| --- | --- |
| [Denoising Steps](app:features/motionSteps) | Finer motion, and a longer wait. A motion in chat must be ready within 4 seconds, so with too many steps it comes too late |
| [Follow the Description](app:features/motionTextWeight) | Closer to what you wrote; too high looks stiff |
| [Follow the Path](app:features/motionPathWeight) | She keeps more exactly to the path when she walks across the desktop; too high makes her steps unnatural. Only ARDY has it: with HY-Motion the row is gray |

The ⓘ of each row gives its range and default. When all three are gray and say "The motion generation service isn’t connected", click "Test Connection" once.

To go back, click "Reset to Default" on the "Motion Generation Values" row. A change of motion model also puts the three back to the defaults of the new model.

## Motions on her own while chatting

This works as soon as the motion generation component is installed, or your own service is connected; there is nothing else to turn on.

| Switch | When on | Default |
| --- | --- | --- |
| [Live Motion Generation in Chat](app:features/motionBackend) | While chatting, when none of her existing motions fits, she makes one on the spot | On |

A motion in chat must be ready within 4 seconds. If it isn't, she leaves it out this time and speaks as usual, so you never wait and never get another motion in its place. It is then made and saved in "Operator’s Motions", ready for the next time. The model loads when you talk with her, and after 5 minutes without use its memory is given back; the first motion after that is more likely to come too late, most of all with HY-Motion. If the same description was made before, the finished one is used.

While she is idle, she sometimes does one of the motions in your favorites.

## Common problems

| Message | What to do |
| --- | --- |
| The motion generation component is not installed yet | Click "Install", then "Install" on the "Motion Generation Component" row |
| The installed motion generation component doesn’t work with this version of the app | Click "Update", then "Update" on the "Motion Generation Component" row |
| Motion generation service is not connected | Click "Connect", then choose "Built-In" as the connection mode and install the motion generation component, or choose "Address", fill it in and click "Save" |
| No version of the built-in component is published for this computer yet | Click "Refresh" and try again. If there is still none, deploy the service yourself as on this page on the website, then choose "Address" to connect it |
| The motion generation service is not set up or unreachable | See whether the motion generation component is installed; with your own service, whether it is running and the address and token are right. Then click "Test Connection" |
| Can’t connect | Nothing answered at this address. See whether the service is running and the address is right |
| The motion generation service is starting up or busy | Wait a moment and try again. The first use must load first |
| The motion generation service encountered an error | Say it another way and try again |
| The generated motion could not be adapted to this Operator | Say it another way, with a simpler motion |
| Favorites are full; remove some favorites and try again | Remove some favorites you don't use (up to 200 are kept) |

**She only does her existing motions while chatting**: see whether "Live Motion Generation in Chat" is on. If it is, there are two possible reasons:

- The service is too slow and took over 4 seconds. The motion is then made and saved in "Operator’s Motions".
- A Windows computer with about 8 GB of video memory can't hold both the built-in Breeze voice and motion generation on this computer. While she speaks she uses only the motions she has. When she is done, the new ones she wanted are made and saved in "Operator’s Motions", ready for the next time.

**Her next line comes a little later after a motion was generated (Windows)**: on a graphics card with about 8 GB of video memory, the voice gives up its video memory while this computer generates a motion, and loads again when she next speaks. This doesn't happen when the motion generation service runs on another computer.

<!-- web -->

## Deploy the motion generation service

The service's code is in the `motion` folder of [this project's repository](https://github.com/Paradox07127/Automated-Agentic-Complex). If you use it on this computer only, you don't need to deploy anything: install the built-in motion generation component. To deploy it, first install Git and Python 3.12, then download the repository:

```bash
git clone https://github.com/Paradox07127/Automated-Agentic-Complex.git
```

The setup script downloads models and packages from Hugging Face, GitHub and the Python package index. If it stops halfway, run it again; finished downloads aren't repeated. Roughly this is downloaded:

| Installed on | Downloads | Total |
| --- | --- | --- |
| Mac | Motion model ARDY 0.77 GB, text model Multilingual-kimodo 0.25 GB, Python packages 0.20 GB | About 1.2 GB |
| Windows | Motion model ARDY 0.77 GB, text model Multilingual-kimodo 0.25 GB, the CUDA build of PyTorch 1.99 GB, other Python packages 0.09 GB | About 3.1 GB |

### Step 1: Make a token

The service must have a token. The token file holds just one line of text that you choose; don't use a password you use elsewhere. Let Python make one:

```bash
python3 -c "import secrets; print(secrets.token_urlsafe(32))" > ~/motion-token.txt
```

On Windows, replace `python3` with `py -3.12`, and save the printed line as `motion-token.txt` with Notepad.

### Step 2: Install

**Mac** (Apple silicon):

```bash
cd Automated-Agentic-Complex
python3.12 motion/setup_mac.py ~/motion-service
```

**Windows** (in PowerShell):

```powershell
cd Automated-Agentic-Complex
py -3.12 motion\setup_windows.py D:\motion-service
```

When it's done, the last line prints a start command. Note it down, and replace `TOKEN_FILE` in it with the full path of your token file.

### Step 3: Start and connect

**Let the app start it**: choose "Address" as the connection mode and enter `http://127.0.0.1:48830`; open "Advanced", turn on "Local Command", and put the command above in "Command". Keep the quotes around the paths.

| System | What the command looks like |
| --- | --- |
| Mac | `"<repository>/motion/run_mac.sh" "<deploy folder>/venv/bin/python3" "<deploy folder>/models" "<token file>" 48830` |
| Windows | `"<repository>\motion\run_windows.bat" "<deploy folder>\venv\Scripts\python.exe" "<deploy folder>\models" "<token file>" 48830` |

After the app starts it, it waits up to 90 seconds for the port to open; after that it says "Failed to Start".

**Start it yourself**: run the same command in a terminal (in PowerShell on Windows, put `& ` in front of it), choose "Address" as the connection mode, and fill in `http://127.0.0.1:48830`. To check that it's running:

```bash
curl -H "Authorization: Bearer <token>" http://127.0.0.1:48830/v1/health
```

If the answer has `"ok": true`, it's ready. Then paste the line in the token file into the token field in the app, click "Save", and click "Test Connection".

**On another computer**: let the service listen only on `127.0.0.1` there, run `ssh -N -L 48830:127.0.0.1:48830 <that computer>` in a terminal on this computer and keep it open, and set the address to `http://127.0.0.1:48830`.

> [!WARNING]
> By default the service listens only on `127.0.0.1`. Don't open the port to the internet. When you connect to another computer over `http://`, the token and descriptions travel unencrypted.

### Options you can add at the end of the command

| Option | What it does | Default |
| --- | --- | --- |
| `--warm` | Load the text model together with the motion model at the start, so the first motion comes sooner; not for HY-Motion | Loaded when first needed |
| `--text-idle-s <seconds>` | How long without a new description before the text model is released from memory; 0 keeps it loaded | 900 |

After the text model is released, the next new description has to load it again and takes a little longer.

## Connect another motion model

Any service that answers in the same format works; see [External Motion Generation Service](../../architecture/motion-provider.en.md) for the format. The service in the repository uses ARDY by default and also supports Kimodo and HY-Motion.
