# Character package tools and motion generation

[简体中文](characters.md) · [Documentation index](../README.en.md)

`agent/agentd/character_library.py` validates the format of character libraries and packages.

## Build tools

`characters/build.py` is the single entry point for the character package build tools: `python3 -I characters/build.py <tool> [args...]` runs `characters/agentic_complex_build/<tool>.py`. The app imports external motion; see [Importing external motion](../guides/motion-import.en.md).

## Character library

The repository has no characters and no character library. Character packages are imported into the local library at run time. agentd started without `--character-catalog` and without `AGENTD_DEV_CATALOG` has no library and starts without a character, as with an empty library.

## Native bundle packing

`characters/packaging/pack_v2.py convert` turns the package directory the build tools write into the package file (one `.acchar` per character: a stored zip with readable entry names); `characters/packaging/native_bundle.py` checks that directory before the conversion and deletes the files nothing uses, and it checks an extracted package. Neither starts a Metal device, uses the network or launches a host.

Run from the `characters/` directory:

```sh
python3 packaging/native_bundle.py verify DIRECTORY
```

- The package root's `bundle.json` names the character's documents (`presentation`, `actor_archive`, `source`, `library`, `graph`, `lighting`, and optionally `library_ssaa1` and `vulkan_frame`) by `{"file": ...}`, an entry name from the package root, and gives the package's `format` and the clip she starts with (`default_clip`). `format` must equal `package_format.VERSION`; with another, agentd reports `package_of_another_version` and neither renderer loads the package. Add 1 to `VERSION` when any file of the package is written another way. Her appearances stand only in the presentation document, whose first one she starts in. The presentation document `presentation.json` sits at the package root, and its rows (`render`, `animation.palette_contract`, `animation.data`, `interaction.data`) also use entry names (such as `animation/actions.json`): readers open the entry by name and check its JSON and fields, and loading a package computes no hash. No document binds another by SHA-256 (the frame graph carries no `manifest_sha256`, the presentation document no source identity); a name a document looks up and does not find is an error that names both.
- An action clip's files are `actor/clips/<action name>.{json,keys}`, a facial clip's `animation/facial-clips/<timeline>.<name>.json` (`<name>.json` without a timeline). A name must match `^[A-Za-z0-9_.-]{1,120}$` and differ, ignoring case, from every other in its directory, and may not be a Windows device name (such as `con`); a writer given one that does not fails with `unsafe_clip_name` or `clip_name_collision`.
- `verify` and `prune` take an extracted package. `verify` fails on a packaged file no runtime document reaches; the import reports `provenance/*.json` (outfit, VMD and motion imports) are opened by name and count as reached. It also checks that the default clip is fully prepared in the first appearance. Tools that edit a package call `prune` before they pack it again; it deletes the files no runtime document reaches and the directories it leaves empty.
- `python3 -m agentic_complex_build.garments <unpacked package> [--appearance name]` (run in `characters/`) finds the garments an arm or a leg passes through and writes the optional `interaction/garments.json` and `interaction/garments.bin` (cloth particles, materials and the binding of every level of detail); it changes no other file. A garment is `off` (it can be taken off) when nothing is missing behind it and no covered skin of the trunk or the upper legs becomes bare, else `pull` (it only stretches). No document names the two files; `package_files` keeps them by name.
- A character package holds no scenery. The renderer draws the room behind her on the character page (wall, floor, lines, her shadow and the shade at her feet) from files built into its program, so imported PMX, VRM, FBX and glTF models stand in the same room. A package has two things for it: the `capsules` of `lighting/spheres.json`, which give the shade at her feet, and optionally `interaction/side-view.tex`, the picture of her side on the wall, named by `interaction.side_view` of `presentation.json`. An entry name that starts with `stage/`, in older packages, means a file the renderer has; such a package loads as before and these draws are left out.
- `vulkan_frame` is the Windows renderer's frame table `vulkan/frame.bin` (magic `EFWVKP01`, its programs the game's original SPIR-V, its formats and render states Vulkan's values) in the package, with the rest of the `vulkan/` data (`materials`, `shaders` and so on) stored by name and its programs named, not keyed by SHA-256; its format is defined in `characters/packaging/package_format.py`. With it, `verify` requires a frame table whose magic and version are `package_format.MAGIC` and `VERSION`, whose header lengths match the file with every table inside it, and, for every blob record, a name that `blob_name_ok` accepts, naming a file of the package. A blob record holds only a name and a size, no SHA-256; the Windows renderer checks the size on load.

## Motion generation service

`motion/` provides reference implementations with NVIDIA ARDY (default, `ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60`), Kimodo and Tencent HY-Motion 1.0 that generate SOMA-30 motion from a text description. agentd's Motion Generation feature can connect to any compatible service. See [External motion generation service](motion-provider.en.md).

`services.motion` defaults to `app`: agentd (`agent/agentd/motion/installed.py`) runs the app's own `motion/server.py` (in the agentd component's `payload/services/motion`) on the model picked under Motion Model, ARDY by default, with the Python and models of the component `service.motion`. It starts when it is used, stops after 5 minutes without use or when she is hidden, listens on a free loopback port and gets a new token at each start. Without the component, or with one before `OLDEST` in `installed.py`, the reason is `no_service`; a start that fails gives `ensure_failed`. Its output is `motion-run/logs/server.out` in the state directory; **Delete All Local Data** removes it.

| File | Contents |
|---|---|
| `server.py` | HTTP service: `GET /v1/health`, `GET /v1/skeleton`, `POST /v1/generate`, `POST /v1/warm`; every request must carry `Authorization: Bearer <token>`; defaults to `--backend ardy` (autoregressive diffusion) and also supports `kimodo`, `both`, `hymotion` and `hymotion-lite` |
| `backend_ardy.py` | Loading and generation for ARDY |
| `backend_both.py` | `--backend both`: ARDY and Kimodo in one service sharing a text encoder; acts done on the spot and several acts in a row come from Kimodo, a single act that goes somewhere and routes from ARDY |
| `text_encoder_multilingual.py` | The text encoder (torch, on MPS or CUDA): reads Chinese, Japanese and English as typed, gives a 4096-d vector and says whether an act described in Chinese or Japanese travels or turns |
| `acts.py` | Tells from the words of an English prompt whether the act travels or turns |
| `text_encoder.py` | Loads the text encoder on demand, releases it when idle and keeps what it said of recent prompts |
| `backend_kimodo.py` | Loading and generation for Kimodo |
| `backend_common.py` | What the ARDY and Kimodo backends share |
| `hymotion.py`, `backend_hymotion.py` | The networks and two text encoders of HY-Motion 1.0 and Lite; turns its 22 joints into SOMA-30. It takes no route constraints |
| `bench.py` | Acceptance benchmark |
| `lora/train.py` | Kimodo LoRA fine-tuning; `server.py --backend kimodo --lora` merges the result |

Start the service (Kimodo; for ARDY use `motion/run_mac.sh` or `motion/run_windows.bat`):

```sh
python3 -I -u motion/server.py --backend kimodo --text-model <text encoder directory> --token-file <token> --host 127.0.0.1 --port 48830 --device mps
```

The environment variables Kimodo needs are at the top of `motion/backend_kimodo.py`; `server.py --help` lists its arguments.

On an Apple Silicon Mac, run `motion/setup_mac.py <deploy dir>` once with Python 3.12: it makes `<deploy dir>/venv`, installs the hash-pinned `motion/requirements-mac.lock` and ARDY (the same commit as `setup_windows.py`), puts the ARDY weights and the text encoder Multilingual-kimodo in `<deploy dir>/models`, and prints the local command for `motion/run_mac.sh`. On Windows use `motion/setup_windows.py`, described in [External motion generation service](motion-provider.en.md).

## Video motion capture service (optional add-on)

`mocap/` is the video motion capture HTTP service; its plugin `motion_capture` is off by default. `services.mocap` defaults to `app`: agentd (`agent/agentd/mocap/installed.py`) runs the app's own `mocap/server.py` (in the agentd component's `payload/services/mocap`) with the Python and models of the component `service.mocap`. It starts at the first use, loads its models while it already listens, stops 5 minutes after the last use and listens on a free loopback port. It also starts once when the component is installed: the system compiles newly installed models, for about half a minute on a Mac. Without the component the reason is `no_service`. The record can also name a service of your own by direct URL or local command, as `tts` and `motion` do. **Operator › Mocap** supports following a shared screen or window live, and motion capture from local video files.

| File | Contents |
|---|---|
| `server.py` | HTTP service: `GET /v1/health`, `POST /v1/analyze` (clip analysis), `GET /v1/stream` (WebSocket, live inference frame by frame); started with `--token-file`, all require `Authorization: Bearer <token>`, otherwise none is checked |
| `backend_instant.py` | Streaming and clip InstantHMR (CoreML/CUDA/CPU) body and fingers plus MediaPipe face blendshapes |
| `fit.py` | Reads the pose from each picture and from its mirror image, which err in different ways, and joins the two; what the joints' places in the picture tell little of, such as how far a hand is from the camera, goes by the course of the pictures before as well, and so shakes less. When one of the two takes the front of the body for its back, the one that goes on from the picture before counts |
| `ground.py` | Stands the pose on a level floor: takes out the camera's tilt, tells which foot carries the body (when the camera goes along with a walk, the floor goes back faster than the background behind it; the feet that stand show by how much, and that is taken off), and gives a standing pose to legs the picture lacks: she stands in place, and when the body turns one foot after the other steps round, the quicker the farther the feet are behind |
| `smoothing.py` | Steadies the pose of one person by the pictures before and after: an arm, a leg or the whole body that is elsewhere in a single picture does not count; a leg that leaps to about where the other one was is taken for that one, and both stay where they were, for 0.35 seconds at the most, and are put right at once when the person has only just been seen; legs that are truly quick, in a kick or a cartwheel, go on; a limb whose place in the pictures leaps turns there at 20 radians a second at the most; a sudden turn of the whole body is doubted until the pictures have agreed on it for 0.12 seconds (0.3 in a recorded video), then turned to rather than flipped to |
| `sequence.py` | The npz that `analyze` returns, `endfield-mocap-sequence/v1`; `cuts` are the frames at which the picture is cut or somebody else is followed |
| `backdrop.py` | How the background moved since the frame before, that is, what the camera did; it tells which foot moves |
| `face_mapper.py` | Facial expression and gaze mapping onto semantic channels (gaze, blinks, vowels, emotions); agentd's retarget maps those onto the character's controls in `original-face-controls.json` |

Live follow uses two WebSockets: `GET /mocap/live/stream` from the shell to agentd and `GET /v1/stream` from agentd to the service. Both carry the same binary message, five 8-byte little-endian floats followed by the JPEG: the seconds since the last frame, then the left, top, right and bottom of the picture within the whole window, as fractions of it. A text message from agentd tells the service whether to look for the face, from the next frame on. Fingers and face are saved in agentd's mocap settings, and a change during a follow applies from the next frame. A pose has no `face` while the picture shows none: for 0.5 seconds she keeps the expression she had, then it fades and she has her own and blinks again. As soon as the service has found the person in a frame it answers with the part to send next, and agentd asks the shell for it; the pose of the frame and its fit to the current character follow. Four steps thus overlap, each with one frame at most, and no frame waits in a queue: the service finds the person, runs the body network and works out the pose, and agentd fits it to her. The pose of a frame is sent once one taken over 25 ms later is worked out too (the next one at 30 a second, the second next at 60), which tells shaking from moving; it does not wait when the picture is still, when the person is gone or another one is followed, or when the service ends the stream. A recorded video shows what comes before and after each frame, and is steadied the same way. `timing_ms` in the answer gives the milliseconds of each. `dt` is the seconds since the pose before: the smoothing in the service and in the fit goes by it, so that a follow feels the same at any frame rate. The answer also says where each joint is in the picture and whether the picture shows it; the shell gives that to the page with the same picture, which draws the skeleton. Only agentd judges whether the video has her body: it has from a pose on, until none has come for 1 second (`settle` in `mocap/service.py`). At each change it sends `{"held": true}` or `{"held": false}`, also while the service does not answer. By it the shell lets clicks through her and clears what is beside her; the end of a follow always frees her. The shell waits for the window to change, and reads the capture track directly rather than a `<video>`. A 60 Hz display shows the pictures of a video of 24 or 25 a second for a longer and a shorter time by turns; the shell recognizes such a video and gives its pictures the even times it was made with.

The shell hands each pose to the renderer with the time of its picture. The renderer plays the poses by the times of the pictures, not by when they arrive: how far she is behind the pictures follows, slowly, how late the poses are on average, and several poses that come in one frame are all on her way. So she moves at an even speed however early or late a pose is. When she falls more than 0.2 seconds too far behind, because poses were held up, she goes at twice the speed until she has caught up. Body, place, fingers and face are in one message and share its time. While the next pose has not come she goes on a little as she went and comes to rest within the time of one picture, and when it comes she goes on to it from there without a leap. After 0.8 seconds without one she returns to her own motion. When two pictures are more than 0.2 seconds apart, when the time goes back because it is another video, or when somebody else is in the picture (the pose then has `new_person`), she goes over to the new pose in about 0.3 seconds from how she is drawn at that moment and leaves out the rest of the old ones; for somebody else she stays where she stands and does not go back to where she began. Starting and ending a follow take 0.25 seconds, as long as the change between two clips of her own.

The service puts together what has changed over the last few pictures of the whole window: what fills a rectangle is the video, which gives the camera; people elsewhere on the page do not count, nor does a page that draws all of itself anew now and then. Someone who moves in front of a background that never changes shows no edges: the video found before stays, or else the whole window counts. It follows the one person in the video who moves most. The detector looks about every 80 ms; between two looks their box goes with the joints of the frame before, and the detector looks at once when they leave that box, are lost, or the picture is cut or shows another part. Each answer names the part to send next, the surroundings of that person, so that they are larger in the picture; it asks for the whole window every 0.2 seconds until the video is found, then every 2 seconds to see whether it has moved, and every 0.2 seconds again while more of the window changes than the video it knows. While nobody is found there is no pose, and she returns to her own motion after a moment; somebody else is taken only when the person has been gone for over 0.5 seconds or is not there after a cut, or when another has moved over 4 times as much for 2 seconds. Closing the connection ends the follow, and the service drops that stream's tracking state. Minimizing the main window does not end it; closing it does, and so does a dance or the card table.

The person's place and size in the picture do not move her: a picture does not tell a camera that pans, tracks or zooms from a person who walks. Only her feet do: the foot that carries the body stays where it came down and the hips pass over it, so she walks when the person really steps, and stays within about half a metre of where she began. A foot holds its place up to 3 cm away from where the person's own is by their pose; past that it goes along, so that a contact told wrong stretches no leg. A foot that lifts goes on from there as the person's does and is not pulled back; one that counts as down while it is over 2.5 cm up is brought down by 2.5 cm only. The hips are steadied over 0.1 seconds, less the faster they move so that they do not run on past a sudden stop, and come down by up to 2 cm rather than straighten a knee that the person bends. Whatever part of her is lowest lies on the floor: her soles, hands, knees, elbows, trunk or head, so she can also sit, kneel, lie and stand on her hands; as only a rough height is known in a jump, she stays on the floor there and pulls up her legs. In a clip from a recorded video she goes over to another shot or person in 0.3 seconds from how she was; each shot is fitted alone, with its own size, place and contacts, from where she began, so that the person in one does not move her in another. The clip loses her travel: where the floor runs back under a foot faster than 0.4 m/s the foot goes with it, otherwise it holds where it came down. The fit (`characters/agentic_complex_build/mocap_retarget.py`) turns head, chest, hips and feet relative to how the character stands, puts a hand that is at the person's head, trunk, knee or other hand at the same place on her, whose arms and shoulders have other lengths, keeps her hands out of her body and over the floor, then ends with the same steps as a generated motion: elbows and knees bend about their own hinge only, the forearm shares the wrist's roll, and the helper bones are worked out again.

A motion taken from a video goes straight into her motion library (source `capture`, titled after the video file). Playing, keeping, adding to the table and deleting use the same routes as a generated motion, and one that is not kept leaves with the limit of the recent ones. A kept one is also played while she idles; in a conversation she does not know of them, as the title is only a file name.

Start the service:

```sh
python3 -I -u mocap/server.py --host 127.0.0.1 --port 48840
```

On an Apple Silicon Mac run `mocap/setup_mac.py <deploy dir>` once with Python 3.12, on Windows (NVIDIA GPU, driver 580 or newer) `mocap/setup_windows.py <deploy dir>`. Both do the same: they list what they download and how much disk it takes and ask whether to go on (`--yes` does not ask), make `<deploy dir>/venv` with the hash-pinned `mocap/requirements-instant-mac.lock` or `requirements-windows.lock`, download a fixed commit of the InstantHMR code to `<deploy dir>/InstantHMR` and the four models to `<deploy dir>/weights` (checked where the publisher gives a sha256), then load the models once and fail if they do not run on Core ML or CUDA. On a Mac, Core ML compiles them in that step, for over a minute, and not at the first live follow. A second run keeps what is there. The command printed last goes into the settings as the local command.

The Windows lock has the same direct dependencies without Core ML; torch comes from PyTorch's CUDA 13.2 index and `onnxruntime` is `onnxruntime-gpu` for CUDA 13. `mocap/run_windows.bat <python> <weights dir> <port> [server.py options]` runs `server.py` with `--device cuda`; the Mac command runs `server.py` directly. To check a token, add `--token-file <token file>` to the command and enter the same token in the settings. The commands that make the locks are at the top of each `requirements-*.in`.

Fingers come from the MHR-70 finger points of InstantHMR. Turning fingers off keeps the wrist motion and leaves the fingers at rest, in a video and in a live follow.

## Tests

The character tool tests use the agentd environment with NumPy installed.

```sh
cd characters/Tests/Python && ../../../agent/.venv/bin/python -I -m unittest discover -s . -p 'test_*.py'
```

Tests of the motion generation service:

```sh
cd motion && python3 -I -m unittest discover -s tests
```
