# Character package tools and motion generation

[简体中文](characters.md) · [Documentation index](../README.en.md)

`agent/agentd/character_library.py` validates the format of character libraries and packages.

## Build tools

`characters/build.py` is the single entry point for the character package build tools: `python3 -I characters/build.py <tool> [args...]` runs `characters/agentic_complex_build/<tool>.py`. For external motion import (`import_motion`, `import_vmd`), see [Importing external motion](../guides/motion-import.en.md).

## Character library

The repository has no characters and no character library. Character packages are imported into the local library at run time. agentd started without `--character-catalog` and without `AGENTD_DEV_CATALOG` has no library and starts without a character, as with an empty library.

## Native bundle packing

`characters/packaging/native_bundle.py` builds a new package directory from explicit SHA-bound inputs, and `characters/packaging/pack_v2.py convert` turns it into the package file (one `.acchar` per character: a stored zip with readable entry names). It copies the presentation document (`presentation.json`), actor archive, draw manifests, programs and payloads unchanged. The generated lighting/HDRI descriptors get rebased paths, with cascaded SHA changes. Building and verifying start no Metal device, use no network and launch no host.

Run from the `characters/` directory:

```sh
python3 packaging/native_bundle.py build --recipe RECIPE.json --output NEW_DIRECTORY
python3 packaging/native_bundle.py verify NEW_DIRECTORY --deny-external-reads
```

- In the package root's `bundle.json`, a character's entry names its documents (`presentation`, `actor_archive`, `source`, `library`, `graph`, `lighting`, and optionally `library_ssaa1` and `vulkan_frame`) by `{"file": ...}` alone, with no `sha256`, `byte_count` or `files`. The presentation document `presentation.json` sits at the package root, and its rows (`render`, `animation.palette_contract`, `animation.data`, `interaction.data`) also use `file` alone, an entry name from the package root (such as `animation/actions.json`): readers open the entry by name and check its JSON and fields, and loading a package computes no hash. No document binds another by SHA-256 (the frame graph carries no `manifest_sha256`, the presentation document no source identity); a name a document looks up and does not find is an error that names both.
- An action clip's files are `actor/clips/<action name>.{json,keys,oracle}`, a facial clip's `animation/facial-clips/<timeline>.<name>.json` (`<name>.json` without a timeline). A name must match `^[A-Za-z0-9_.-]{1,120}$` and differ, ignoring case, from every other in its directory; a writer given one that does not fails with `unsafe_clip_name` or `clip_name_collision`.
- `verify` and `prune` take an extracted package (`character.json` at its root, references naming entries from the root) or a bundle directory `build` writes. `verify` fails on a packaged file no runtime document reaches; the import reports `provenance/*.json` (outfit, VMD and motion imports) are opened by name and count as reached. It also checks that the default clip is fully prepared in the default appearance and, when the caller passes them as `required`, in other appearances: the outfit tools pass both appearances of a weapon toggle. The package carries no coverage receipt. Tools that edit a bundle call `prune` before they list its files again; it deletes the files no runtime document reaches and the directories it leaves empty.
- `build` refuses a frame graph that is not in `neutral_package.emit_metal`'s form, the form the Windows packager splits into its neutral package. Tools that change a frame graph write it in that form with `write_neutral`. The package carries no neutral package.
- An entry may also have `vulkan_frame`: the Windows renderer's frame table `vulkan/frame.bin` (magic `EFWVKP01`, its programs the game's original SPIR-V) in the package, with the rest of the `vulkan/` data (`actor`, `materials`, `shaders` and so on) stored by name and its programs named, not keyed by SHA-256; its format is defined in `characters/packaging/package_format.py`. `build` never writes it. Where an entry has it, `verify` requires a frame table whose magic and version are `package_format.MAGIC` and `VERSION`, whose header lengths match the file with every table inside it, and, for every blob record, a name that `blob_name_ok` accepts, naming a listed file of the character directory. A blob record holds only a name and a size, no SHA-256; the Windows renderer checks the size on load. `write_neutral` drops `vulkan_frame`, because the table was built from the old graph.

## Motion generation service

`motion/` is the motion generation service. It keeps an NVIDIA ARDY (`ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60`, default) or Kimodo backend loaded and generates SOMA-30 motion from a text description. agentd's 模型生成 (Model-generated) motion source calls it.

| File | Contents |
|---|---|
| `server.py` | HTTP service: `GET /v1/health`, `GET /v1/skeleton`, `POST /v1/generate`; every request must carry `Authorization: Bearer <token>`; defaults to `--backend ardy` (4-step autoregressive diffusion) and also supports `--backend kimodo` and `--backend both` |
| `backend_ardy.py` | Loading and generation for ARDY with a text encoder (`--text-encoder torch`, `llama` or `adapter`; the first two use Qwen3-8B) |
| `backend_both.py` | `--backend both`: ARDY and Kimodo in one service sharing ARDY's text encoder; acts done on the spot and several acts in a row come from Kimodo, a single act that goes somewhere and routes from ARDY |
| `text_encoder_llama.py` | The Qwen3-8B GGUF text encoder on llama.cpp's `llama-server` (Vulkan on Windows, Metal on macOS), used by `server.py --text-encoder llama` |
| `text_encoder_adapter.py` | Qwen3-Embedding-0.6B + kimodo-qwen3-0.6b adapter text encoder (torch), run in-process by `server.py --text-encoder adapter` |
| `text_encoder_mlx.py` | What the text encoders share: the embedding cache, load on demand with idle release, and the MLX translation of Chinese motion descriptions into English on Apple Silicon |
| `backend_kimodo.py` | Loading and generation for Kimodo and the Qwen3-8B text encoder |
| `geometry-prompts.json` | Geometry prompts encoded at startup (`--warm-prompts`) |
| `bench.py` | Acceptance benchmark |
| `lora/train.py` | Kimodo LoRA fine-tuning; `server.py --backend kimodo --lora` merges the result |

Start the service:

```sh
python3 -I -u motion/server.py --token-file <token> --host 127.0.0.1 --port 48830 --device mps \
  --warm-prompts motion/geometry-prompts.json
```

The backend needs the environment variables `CHECKPOINTS_DIR` (or `CHECKPOINT_DIR`), `MOTION_QWEN`, `MOTION_QWEN_PROJECTION` and `HF_HUB_OFFLINE=1`, described at the top of `motion/backend_ardy.py` and `motion/backend_kimodo.py`. The `server.py` arguments are in the usage text at the top of that file.

On an Apple Silicon Mac, run `motion/setup_mac.py <deploy dir>` once with Python 3.12: it makes `<deploy dir>/venv`, installs the hash-pinned `motion/requirements-mac.lock` and ARDY (the same commit as `setup_windows.py`), puts the ARDY weights, Qwen3-Embedding-0.6B, the kimodo-qwen3-0.6b adapter and Qwen3.5-2B converted to MLX in `<deploy dir>/models`, and prints the local command for `motion/run_mac.sh`. On Windows use `motion/setup_windows.py`, described in [External motion generation interface](motion-provider.md).

## Video motion capture service (optional add-on)

`mocap/` is the video motion capture HTTP service; its plugin `motion_capture` is off by default. `services.mocap` defaults to `app`: the shell passes agentd `--mocap-app`, and agentd (`agent/agentd/mocap/installed.py`) runs the app's own `mocap/server.py` (in the agentd component's `payload/services/mocap`) with the Python and models of the component `service.mocap`. It starts at the first use, stops 5 minutes after the last one and listens on a free loopback port. Without the component the reason is `no_service`. The record can also name a service of your own by direct URL, SSH or local command, as `tts` and `motion` do. The character page's Dance → Video Motion Capture exposes live screen/window share imitation and local video capture under this add-on.

| File | Contents |
|---|---|
| `server.py` | HTTP service: `GET /health`, `POST /v1/analyze` (clip analysis), `GET /v1/stream` (WebSocket, causal live inference frame by frame); started with `--token-file`, all require `Authorization: Bearer <token>`, otherwise none is checked |
| `backend_instant.py` | Causal streaming and clip InstantHMR (CoreML/CUDA/CPU) body plus MediaPipe face blendshapes; clips also get FAH fingers |
| `backend_gemx_fah.py` | High-accuracy GPU backend adapter (GEM-X body + FAH hands) |
| `fah_hands.py` | FAH hands shared by both backends: loading, device choice, and per-frame hands converted to wrist-relative Y-up coordinates |
| `face_mapper.py` | Facial expression and gaze mapping onto semantic channels (gaze, blinks, vowels, emotions); agentd's retarget maps those onto the character's controls in `original-face-controls.json` |

Live follow uses two WebSockets: `GET /mocap/live/stream` from the shell to agentd and `GET /v1/stream` from agentd to the service. Both carry the same binary message, five 8-byte little-endian floats followed by the JPEG: the seconds since the last frame, then the left, top, right and bottom of the picture within the whole window, as fractions of it. Options go as text messages and apply to the frames after them. Once the service has read a frame, agentd asks the shell for the next one while it fits this one to the current character, so inference and fitting overlap and no frame waits in a queue. The shell waits for the window to change, and reads the capture track directly rather than a `<video>`.

The service compares two pictures of the whole window: the part that changes is the video, which gives the camera, and people elsewhere on the page do not count. It follows the one person in the video who moves most, and each answer names the part to send next, the surroundings of that person, so that they are larger in the picture; every 2 seconds it asks for the whole window to see whether the video has moved. While nobody is found there is no pose, and she returns to her own motion after a moment; somebody else is taken only when the person has been gone for over 1 second or is not there after a cut, or when another moved over 4 times as much at two whole pictures in a row. Closing the connection ends the follow, and the service drops that stream's tracking state.

Start the service (`instant` example):

```sh
python3 -I -u mocap/server.py --backend instant --host 127.0.0.1 --port 48840
```

On an Apple Silicon Mac run `mocap/setup_mac.py <deploy dir>` once with Python 3.12, on Windows (NVIDIA GPU, driver 580 or newer) `mocap/setup_windows.py <deploy dir>`. Both do the same: they list what they download and how much disk it takes and ask whether to go on (`--yes` does not ask), make `<deploy dir>/venv` with the hash-pinned `mocap/requirements-mac.lock` or `requirements-windows.lock`, download a fixed commit of the InstantHMR code to `<deploy dir>/InstantHMR` and the four models of `instant` to `<deploy dir>/weights` (checked where the publisher gives a sha256), then load the models once and fail if they do not run on Core ML or CUDA. On a Mac, Core ML compiles them in that step, for over a minute, and not at the first live follow. A second run keeps what is there. The command printed last goes into the settings as the local command. The GEM-X and FAH code and models are not downloaded; the command already points at `GEM-X` and `FAH` in `<deploy dir>`.

The Windows lock has the same direct dependencies without Core ML; torch comes from PyTorch's CUDA 13.2 index and `onnxruntime` is `onnxruntime-gpu` for CUDA 13. `mocap/run_windows.bat <python> <weights dir> <port> [server.py options]` runs `server.py` with `--device cuda`; the Mac command runs `server.py` directly. To check a token, add `--token-file <token file>` to the command and enter the same token in the settings. The commands that make the locks are at the top of the two `requirements-*.in`.

`auto` picks `gemx_fah` only where CUDA is available; on a Mac it serves `instant`: InstantHMR for the body, FAH for the hands.

- **Hands (FAH)**: when `--weights-dir` holds `fah/fah/model.pt` (or `fah/fah-s/model.pt`) and `sam-3d-body-dinov3/model_config.yaml`, `instant` also runs FAH on every frame of `/v1/analyze`, and the npz carries `hands_left`, `hands_right` and `hands_valid`. With finger tracking on and those files absent, retargeting uses the MHR-70 finger keypoints. Turning tracking off keeps wrist motion and leaves fingers at rest in both video and live mode. The response field `has_hands` reports whether finger data drove the pose. FAH's code comes from `--fah-repo` and loads on the first analyze. `hands_ready` in `/v1/health` says whether the files are all there. Live `/v1/stream` does not run FAH (it would take longer per frame than the body model itself).
- **Device**: FAH runs on CUDA where available; on a Mac on Core ML when the Core ML export exists, else on MPS; otherwise on the CPU. With `--device cpu` FAH stays on the CPU too. The FAH part of `gemx_fah` is placed the same way, while the GEM-X body stays on CUDA or the CPU.
- **Core ML export (one-time setup on a Mac)**: build it once, in the same environment with `coremltools` installed (FAH's `coreml` extra); it is written to `<weights-dir>/fah/coreml/`. For FAH-L the build takes over two minutes, peaks around 9 GB of memory and writes several GB, so it is never built inside an analyze request:

  ```sh
  PYTHONPATH=<FAH repo> python3 -m fah.build_coreml --backbone l --weights <weights-dir>/fah --sam3d <weights-dir>/sam-3d-body-dinov3
  ```

  `--backbone l` is `fah/fah`; use `--backbone s` when only the FAH-S weights are present.

## Tests

The Python tests use the agentd environment with NumPy.

```sh
cd characters/Tests/Python && ../../../agent/.venv/bin/python -I -m unittest discover -s . -p 'test_*.py'
```

Tests of the motion generation service:

```sh
cd motion && python3 -I -m unittest discover -s tests
```
