# Character package tools and motion generation

[简体中文](characters.md) · [Documentation index](../README.en.md)

`agent/agentd/character_library.py` validates the format of character libraries and packages.

## Build tools

`characters/build.py` is the single entry point for the character package build tools: `python3 -I characters/build.py <tool> [args...]` runs `characters/agentic_complex_build/<tool>.py`. For external motion import (`import_motion`, `import_vmd`), see [Importing external motion](../guides/motion-import.en.md).

## Sample character library

`characters/sample-library/` is the sample library made of the public text-only character `aide` (助手, Aide). agentd started without `--character-catalog` and without `AGENTD_DEV_CATALOG` reads its `current.json`. `packages/aide/<sha256>/` is a sample character package you can import in the app.

The source files are in `characters/sample-character/` (`character.json`, `persona/card.json`, `persona/lore.json`). Every file in `characters/sample-library/` is output of `agent/agentd/character_tool.py compose`; do not edit them by hand.

After changing the persona card or setting, first refresh the SHA-256 and byte counts in `character.json` from the repository root:

```sh
python3 -I -c 'import hashlib,json,pathlib;r=pathlib.Path("characters/sample-character");p=r/"character.json";d=json.loads(p.read_text());[x.update(sha256=hashlib.sha256((r/x["file"]).read_bytes()).hexdigest(),byte_count=(r/x["file"]).stat().st_size) for x in d["inventory"]+list(d["components"]["persona"].values())];p.write_text(json.dumps(d,ensure_ascii=False,indent=2)+"\n")'
```

Then regenerate the sample library:

```sh
out=$(mktemp -d)/lib && agent/.venv/bin/python3 -I agent/agentd/character_tool.py compose --package characters/sample-character --default aide --output "$out" && find characters/sample-library -mindepth 1 -delete && cp -R "$out"/ characters/sample-library/
```

## Native bundle packing

`characters/packaging/native_bundle.py` builds a new directory from explicit SHA-bound inputs. It copies the presentation document (`presentation.json`), actor archive, draw manifests, programs and payloads unchanged. The generated lighting/HDRI descriptors get rebased paths, with cascaded SHA changes. Building and verifying start no Metal device, use no network and launch no host.

Run from the `characters/` directory:

```sh
python3 packaging/native_bundle.py build --recipe RECIPE.json --output NEW_DIRECTORY
python3 packaging/native_bundle.py verify NEW_DIRECTORY --deny-external-reads
python3 -m unittest discover -s packaging -p 'test_*.py'
```

- A character's `bundle.json` entry names its documents (`presentation`, `actor_archive`, `source`, `library`, `graph`, `lighting`, and optionally `library_ssaa1` and `vulkan_frame`) by `file`, `sha256` and `byte_count`, and `files` lists every packaged file with its SHA-256; each blob a document names carries its SHA-256 too. The presentation document `characters/<id>/presentation.json` names its own documents (`render`, `animation.palette_contract`, `animation.data`, `interaction.data`) by `file` alone, relative to the `render/`, `animation/` and `interaction/` beside it: readers open the file by path and check its JSON and fields, and do not check a `sha256` such a row still carries. No document binds another by SHA-256 (the frame graph carries no `manifest_sha256`, the presentation document no source identity); a name a document looks up and does not find is an error that names both.
- An action clip's files are `actor/clips/<action name>.{json,keys,oracle}`, a facial clip's `animation/facial-clips/<timeline>.<name>.json` (`<name>.json` without a timeline). A name must match `^[A-Za-z0-9_.-]{1,120}$` and differ, ignoring case, from every other in its directory; a writer given one that does not fails with `unsafe_clip_name` or `clip_name_collision`.
- `verify` fails on a packaged file no runtime document reaches. It also checks that the default clip is fully prepared in the default appearance and, when the caller passes them as `required`, in other appearances: the outfit tools pass both appearances of a weapon toggle. The package carries no coverage receipt. Tools that edit a bundle call `prune` before they list its files again; it deletes the files no runtime document reaches and the directories it leaves empty.
- `build` refuses a frame graph that is not in `neutral_package.emit_metal`'s form, the form the Windows packager splits into its neutral package. Tools that change a frame graph write it in that form with `write_neutral`. The package carries no neutral package.
- An entry may also have `vulkan_frame`: the Windows renderer's frame table `vulkan/frame.bin` (magic `EFWVKP01`, its programs the game's original SPIR-V) in the same character directory, with its format defined in `characters/packaging/package_format.py`. `bundle.json` lists it and `vulkan/blobs/`. `build` never writes it. Where an entry has it, `verify` requires a frame table whose magic and version are `package_format.MAGIC` and `VERSION` and, for every blob record, a name that `blob_name_ok` accepts, naming a listed file of the character directory with the recorded SHA-256 and size. Writers leave the header's `scene_sha256` and `manifest_sha256` zero, and no reader checks them. `write_neutral` drops `vulkan_frame`, because the table was built from the old graph.
- `host_inputs.py` in the private renderer (not in this repository) verifies the bundle, then prints the host's existing launch arguments; it launches nothing. The JSON `argv` can go straight into `subprocess.run([host, *argv, ...])`, without a shell. Character ids come from the bundle directory, not a built-in list; an unknown id fails.

## Motion generation service

`motion/` is the motion generation service. It keeps an NVIDIA Kimodo backend loaded and generates SOMA-30 motion from a text description. agentd's 模型生成 (Model-generated) motion source calls it.

| File | Contents |
|---|---|
| `server.py` | HTTP service: `GET /v1/health`, `GET /v1/skeleton`, `POST /v1/generate`; every request must carry `Authorization: Bearer <token>` |
| `backend_kimodo.py` | Loading and generation for Kimodo and the Qwen3-8B text encoder |
| `geometry-prompts.json` | Geometry prompts encoded at startup (`--warm-prompts`) |
| `bench.py`, `latency.py` | Acceptance benchmark and end-to-end latency measurement through agentd |
| `lora/train.py` | LoRA fine-tuning; `server.py --lora` merges the result |

Start the service:

```sh
python3 -I -u motion/server.py --token-file <token> --host 127.0.0.1 --port 48830 --device mps \
  --warm-prompts motion/geometry-prompts.json
```

The backend needs the environment variables `CHECKPOINT_DIR`, `CHECKPOINTS_DIR`, `MOTION_QWEN`, `MOTION_QWEN_PROJECTION` and `HF_HUB_OFFLINE=1`, described at the top of `motion/backend_kimodo.py`. The `server.py` arguments are in the usage text at the top of that file.

## Video motion capture service (optional add-on)

`mocap/` is an external video motion capture HTTP service that is not bundled inside `Agentic Complex.app`. Both the `motion_capture` plugin and `services.mocap` default to `off`, and are enabled and connected under Settings → Services using the same direct URL / SSH / local-command interface as `tts` and `motion`. The Character Motion tab exposes live screen/window share imitation, local video capture, and URL capture under this add-on.

| File | Contents |
|---|---|
| `server.py` | HTTP service: `GET /health`, `POST /v1/analyze` (clip analysis), `POST /v1/frame` (causal single-frame streaming), `POST /v1/stream/reset`; all require `Authorization: Bearer <token>` |
| `backend_instant.py` | Causal streaming and clip InstantHMR (CoreML/MPS/CPU) plus MediaPipe face blendshapes and 3D hands |
| `backend_gemx_fah.py` | High-accuracy GPU backend adapter |
| `face_mapper.py` | Facial expression and gaze mapping onto `original-face-controls.json` |

Start the service (`instant` example):

```sh
python3 -I -u mocap/server.py --backend instant --host 127.0.0.1 --port 48840 --token-file <token>
```

## Tests

The Python tests of `characters/` need NumPy; use the pipeline environment from [Importing external motion](../guides/motion-import.en.md#tool-environment):

```sh
cd characters/Tests/Python && ../../../.local/venvs/pipeline/bin/python3 -I -m unittest discover -s . -p 'test_*.py'
```

Tests of the motion generation service; `test_lora.py` needs PyTorch and reports an import error without it:

```sh
cd motion && python3 -I -m unittest discover -s tests
```
