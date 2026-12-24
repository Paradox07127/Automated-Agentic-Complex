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
- An action clip's files are `actor/clips/<action name>.{json,keys}`, a facial clip's `animation/facial-clips/<timeline>.<name>.json` (`<name>.json` without a timeline). A name must match `^[A-Za-z0-9_.-]{1,120}$` and differ, ignoring case, from every other in its directory; a writer given one that does not fails with `unsafe_clip_name` or `clip_name_collision`.
- `verify` and `prune` take an extracted package. `verify` fails on a packaged file no runtime document reaches; the import reports `provenance/*.json` (outfit, VMD and motion imports) are opened by name and count as reached. It also checks that the default clip is fully prepared in the first appearance. Tools that edit a package call `prune` before they pack it again; it deletes the files no runtime document reaches and the directories it leaves empty.
- An entry name that starts with `stage/` means a texture or mesh of the 3D room every character stands in (wall, floor, grid). These files are built into the renderer, and no character package holds them.
- `vulkan_frame` is the Windows renderer's frame table `vulkan/frame.bin` (magic `EFWVKP01`, its programs the game's original SPIR-V, its formats and render states Vulkan's values) in the package, with the rest of the `vulkan/` data (`materials`, `shaders` and so on) stored by name and its programs named, not keyed by SHA-256; its format is defined in `characters/packaging/package_format.py`. With it, `verify` requires a frame table whose magic and version are `package_format.MAGIC` and `VERSION`, whose header lengths match the file with every table inside it, and, for every blob record, a name that `blob_name_ok` accepts, naming a file of the package. A blob record holds only a name and a size, no SHA-256; the Windows renderer checks the size on load.

## Motion generation service

`motion/` provides reference implementations with NVIDIA ARDY (default, `ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60`) and Kimodo that generate SOMA-30 motion from a text description. agentd's Motion Generation feature can connect to any compatible service. See [External motion generation service](motion-provider.en.md).

`services.motion` defaults to `app`: agentd (`agent/agentd/motion/installed.py`) runs the app's own `motion/server.py` (in the agentd component's `payload/services/motion`) on ARDY, with the Python and models of the component `service.motion`. It starts at the first use, stops 15 minutes after the last one, listens on a free loopback port and gets a new token at each start. Without the component the reason is `no_service`; a start that fails gives `ensure_failed`. Its output is `motion-run/logs/server.out` in the state directory; it holds the motion descriptions, and clearing local data deletes it.

| File | Contents |
|---|---|
| `server.py` | HTTP service: `GET /v1/health`, `GET /v1/skeleton`, `POST /v1/generate`, `POST /v1/warm`; every request must carry `Authorization: Bearer <token>`; defaults to `--backend ardy` (autoregressive diffusion) and also supports `--backend kimodo` and `--backend both` |
| `backend_ardy.py` | Loading and generation for ARDY with a text encoder (`--text-encoder adapter` or `llama`; the latter uses Qwen3-8B) |
| `backend_both.py` | `--backend both`: ARDY and Kimodo in one service sharing ARDY's text encoder; acts done on the spot and several acts in a row come from Kimodo, a single act that goes somewhere and routes from ARDY |
| `text_encoder_llama.py` | The Qwen3-8B GGUF text encoder on llama.cpp's `llama-server` (Vulkan on Windows, Metal on macOS), used by `server.py --text-encoder llama` |
| `text_encoder_adapter.py` | Qwen3-Embedding-0.6B + kimodo-qwen3-0.6b adapter text encoder (torch), run in-process by `server.py --text-encoder adapter` |
| `text_encoder_mlx.py` | What the text encoders share: the embedding cache, load on demand with idle release, and the MLX translation of Chinese motion descriptions into English on Apple Silicon |
| `backend_kimodo.py` | Loading and generation for Kimodo and the Qwen3-8B text encoder |
| `bench.py` | Acceptance benchmark |
| `lora/train.py` | Kimodo LoRA fine-tuning; `server.py --backend kimodo --lora` merges the result |

Start the service (Kimodo; for ARDY use `motion/run_mac.sh` or `motion/run_windows.bat`):

```sh
python3 -I -u motion/server.py --backend kimodo --token-file <token> --host 127.0.0.1 --port 48830 --device mps
```

The environment variables Kimodo needs are at the top of `motion/backend_kimodo.py`; `server.py --help` lists its arguments.

On an Apple Silicon Mac, run `motion/setup_mac.py <deploy dir>` once with Python 3.12: it makes `<deploy dir>/venv`, installs the hash-pinned `motion/requirements-mac.lock` and ARDY (the same commit as `setup_windows.py`), puts the ARDY weights, Qwen3-Embedding-0.6B, the kimodo-qwen3-0.6b adapter and Qwen3.5-2B converted to MLX in `<deploy dir>/models`, and prints the local command for `motion/run_mac.sh`. On Windows use `motion/setup_windows.py`, described in [External motion generation service](motion-provider.en.md).

## Video motion capture service (optional add-on)

`mocap/` is the video motion capture HTTP service; its plugin `motion_capture` is off by default. `services.mocap` defaults to `app`: agentd (`agent/agentd/mocap/installed.py`) runs the app's own `mocap/server.py` (in the agentd component's `payload/services/mocap`) with the Python and models of the component `service.mocap`. It starts at the first use, stops 5 minutes after the last one and listens on a free loopback port. Without the component the reason is `no_service`. The record can also name a service of your own by direct URL or local command, as `tts` and `motion` do. The character page's Dance → Video Motion Capture supports following a shared screen or window live, and motion capture from local video files.

| File | Contents |
|---|---|
| `server.py` | HTTP service: `GET /v1/health`, `POST /v1/analyze` (clip analysis), `GET /v1/stream` (WebSocket, causal live inference frame by frame); started with `--token-file`, all require `Authorization: Bearer <token>`, otherwise none is checked |
| `backend_instant.py` | Causal streaming and clip InstantHMR (CoreML/CUDA/CPU) body and fingers plus MediaPipe face blendshapes |
| `face_mapper.py` | Facial expression and gaze mapping onto semantic channels (gaze, blinks, vowels, emotions); agentd's retarget maps those onto the character's controls in `original-face-controls.json` |

Live follow uses two WebSockets: `GET /mocap/live/stream` from the shell to agentd and `GET /v1/stream` from agentd to the service. Both carry the same binary message, five 8-byte little-endian floats followed by the JPEG: the seconds since the last frame, then the left, top, right and bottom of the picture within the whole window, as fractions of it. A text message from agentd tells the service whether to look for the face, from the next frame on. Fingers and face are saved in agentd's mocap settings, and a change during a follow applies from the next frame. A pose has no `face` while the picture shows none, and she keeps her own expression and blinks. Once the service has read a frame, agentd asks the shell for the next one while it fits this one to the current character, so inference and fitting overlap and no frame waits in a queue. The shell waits for the window to change, and reads the capture track directly rather than a `<video>`.

The service compares two pictures of the whole window: the part that changes is the video, which gives the camera, and people elsewhere on the page do not count. It follows the one person in the video who moves most, and each answer names the part to send next, the surroundings of that person, so that they are larger in the picture; every 2 seconds it asks for the whole window to see whether the video has moved. While nobody is found there is no pose, and she returns to her own motion after a moment; somebody else is taken only when the person has been gone for over 1 second or is not there after a cut, or when another moved over 4 times as much at two whole pictures in a row. Closing the connection ends the follow, and the service drops that stream's tracking state. Hiding the main window does not end it.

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
