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

It needs a motion generation component, which you install with one click in the settings. To run it on another computer, deploy the motion generation service yourself; the steps are in the second half of this page on the website.

## Turn it on and install

1. In [Features › Motion Generation](app:features/plugins.motion_generation), click "Turn On". It takes effect at once.
2. In [Motion Generation Service](app:features/svc_motion), the connection mode is "Built-In" by default. On the "Motion Generation Component" row, click "Install".
3. Read the notes that pop up, and click "Install".
4. When it's installed, click "Test Connection". It really generates a short motion. When you see "Passed" and the generation time, you're done. The first time takes longer, as the models must load.

| Computer | Requirements |
| --- | --- |
| Mac | Apple silicon |
| Windows | NVIDIA graphics card, driver 580 or newer |

The download size and the space it takes are shown when you install. The download is large, so check your network and disk space first. You can click "Cancel" while it downloads. If it doesn't install, the row says why; click "Install" to try again.

The component stays only in the app's own folder and doesn't change other software on your computer. If you don't want it anymore, click "Remove" on the same row. ARDY, the model that makes the motions, is from NVIDIA and is used under the NVIDIA Open Model Agreement; Qwen, the model that reads the text, is from Alibaba and is used under Apache 2.0.

If you have deployed your own motion generation service, choose "Address" as the connection mode, fill it in, and click "Save"; then paste the service's token into [Motion Generation Service Token](app:features/motionToken) and click "Save". When you change the address, the old token is cleared and must be filled in again.

> [!NOTE]
> Generating motions isn't billed per use and doesn't use your chat model's quota. With the built-in component, the descriptions you write are handled only on this computer; when the service runs on another computer, they are sent to that computer.

## Generate a motion

1. Open [Operator › Motions](app:character/motion) and click the "Generate" tab.
2. Describe the motion in up to 300 characters, and click "Generate".
3. When it's ready, the preview on the left plays it once. If you don't like it, change the description, or click "Regenerate".
4. To see her do it on the desktop, click "Desktop Preview" at the bottom.

Each generation makes about 4 seconds of motion. The service has at most 30 seconds to make it; past that, it fails. It takes longer when the service must start first.

Being specific works better: say which hand, which direction, and how many times.

## Keep the ones you like

All generated motions are under "Operator’s Motions" below. Click one to see it again.

- **Recent**: keeps only the newest 10. Beyond that, the oldest are deleted first.
- **Favorites**: click the star icon to keep one, up to 200.
- **Add to Library**: only for favorites. Once added, it sits with her other motions and can be used in the motion editor, and its line says "In the motion library". A motion that walks can be added too: she really walks across the desktop, and skips it when there is no room beside her.
- **Imported**: motions you imported are listed here too, except dances. Click one to see it in "Library".
- Click "Rename" to rename one, or the delete icon to delete it after you confirm. Deleting can't be undone. For one in the motion library, both places change together.

> [!WARNING]
> Motions in "Recent" are deleted automatically. Add the ones you like to favorites right away.

## Motions on her own while chatting

Both switches below need the motion generation component installed, or your own service connected, first.

| Switch | When on | Default |
| --- | --- | --- |
| [Live Motion Generation in Chat](app:features/motionBackend) | While chatting, when none of her existing motions fits, she makes one on the spot | Off |
| [New Motions While Idle](app:features/motionAmbient) | When you are at the computer but not busy, she quietly makes one, saves it in "Operator’s Motions", and does it later when idle | Same as the switch above |

A motion in chat must be ready within 4 seconds. If it isn't, she uses one of her existing motions, so you never wait. If the same description was made before, the finished one is used.

While idle, she makes at most one motion every 10 minutes, and stops while 4 of the motions she made this way are not in Favorites. Favorites do not count; deleting or favoriting one makes room for another. She doesn't make any when:

- The laptop isn't plugged in.
- You are typing, in a meeting, playing a game, using a full-screen app, or away from the computer.
- She is talking, listening to you, or hidden.

## Common problems

| Message | What to do |
| --- | --- |
| The motion generation component is not installed yet | Click "Install", then "Install" on the "Motion Generation Component" row |
| Motion generation service is not connected | Click "Connect", then choose "Built-In" as the connection mode and install the motion generation component, or choose "Address", fill it in and click "Save" |
| No version of the built-in component is published for this computer yet | Click "Refresh" and try again. If there is still none, deploy the service yourself as on this page on the website, then choose "Address" to connect it |
| The motion generation service is not set up or unreachable | See whether the motion generation component is installed; with your own service, whether it is running and the address and token are right. Then click "Test Connection" |
| Can’t connect | Nothing answered at this address. See whether the service is running and the address is right |
| The motion generation service is starting up or busy | Wait a moment and try again. The first use must load first |
| The motion generation service encountered an error | Say it another way and try again |
| The generated motion could not be adapted to this Operator | Say it another way, with a simpler motion |
| Favorites are full; remove some favorites and try again | Remove some favorites you don't use (up to 200 are kept) |

**She only does her existing motions while chatting**: see whether "Live Motion Generation in Chat" is on. If it is, there are two possible reasons:

- The service is too slow and took over 4 seconds.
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
| Mac | Motion model ARDY 0.77 GB, text model Qwen3-Embedding-0.6B 1.21 GB plus its adapter 0.07 GB, Qwen3.5-2B for translating Chinese into English 4.57 GB, Python packages 0.26 GB | About 6.9 GB |
| Windows | Motion model ARDY 0.77 GB plus projection 0.07 GB, the `Q4_K_M` build of the text model Qwen3-8B 5.03 GB, llama.cpp 0.04 GB, the CUDA build of PyTorch 1.99 GB | About 7.9 GB, plus the other Python packages ARDY needs; see their download pages for sizes |

On Windows, with the `Q6_K` build, the text model is 6.73 GB.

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

The default text model is `Q4_K_M`. If you have plenty of video memory, you can add `--quant Q6_K` at the end: a little better quality, a little more memory.

When it's done, the last line prints a start command. Note it down, and replace `TOKEN_FILE` in it with the full path of your token file.

### Step 3: Start and connect

**Let the app start it**: choose "Address" as the connection mode and enter `http://127.0.0.1:48830`; open "Advanced", turn on "Local Command", and put the command above in "Command". Keep the quotes around the paths.

| System | What the command looks like |
| --- | --- |
| Mac | `"<repository>/motion/run_mac.sh" "<deploy folder>/venv/bin/python3" "<deploy folder>/models" "<token file>" 48830` |
| Windows | `"<repository>\motion\run_windows.bat" "<deploy folder>\venv\Scripts\python.exe" "<deploy folder>\models" "<token file>" 48830` |

After the app starts it, it waits up to 90 seconds for the port to open; after that it says "Failed to Start".

**Start it yourself**: run the same command in a terminal, choose "Address" as the connection mode, and fill in `http://127.0.0.1:48830`. To check that it's running:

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
| `--text-idle-s <seconds>` | How long without a new description before the text model is released from memory; 0 keeps it loaded | 900 |
| `--text-model <file>` | On Windows, the path of the `Q6_K` model when you use it | `Q4_K_M` |

After the text model is released, the next new description has to load it again and takes a few seconds longer.

## Connect another motion model

Any service that answers in the same format works; see [External Motion Generation Service](../../architecture/motion-provider.en.md) for the format. The service in the repository uses ARDY by default and also supports Kimodo.
