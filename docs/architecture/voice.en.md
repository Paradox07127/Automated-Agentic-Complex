# Speech synthesis service

[简体中文](voice.md) · [Documentation index](../README.en.md)

## Overview

`voice/tts-service/` is an HTTP speech synthesis service based on GPT-SoVITS. It runs on a TTS host with an NVIDIA GPU. agentd sends text to `POST /speech_stream`. For deployment and connection, see [Deploying the voice service](../guides/tts-deploy.en.md). The default local engine, Breeze, does not use this service; see [The local Breeze engine](#the-local-breeze-engine).

## Files

| File | Contents |
|---|---|
| `serve_tts.py` | FastAPI service. `python serve_tts.py [port] [--listen-address ADDR]`; default port 9888, default address `127.0.0.1` |
| `auth.py` | Reads the token file; the ASGI middleware `TokenAuth` checks `Host` and the Bearer token |
| `model_residency.py` | Keeps up to 3 runtimes resident and evicts the least recently used one when full. Before a load it checks free GPU memory, leaving 8 GiB for other jobs when the ws launcher registered a shared job (`AAC_TTS_GPU_JOB`) and 512 MiB otherwise; when it is short, it evicts resident runtimes, least recently used first, and tries again, and answers HTTP 503 only when even that is not enough |
| `postprocess.py` | The `fix` post-processing (numpy only): suppresses 5–12 kHz tonal lines, and trims the tail on the last fragment |
| `voice_packs.py` | Voice packs: checks an uploaded pack, unpacks it into `<TTS root>/voices/`, and derives the registry from the installed voices. Standard library only |
| `tts_runtime.py` | Loads the weights of one language of an installed voice and synthesizes; installs `SegmentRecorder`. v5turbo voices use the same base SoVITS, BERT, HuBERT and vocoder: v5turbo voices with the same `game_lexicon` share one runtime, and on a change of voice or language `Runtime.switch` copies that voice's AR weights into the loaded modules in place (about 0.07 s), so the CUDA graphs the accelerated AR captured stay in use. Each v5dev voice has its own runtime |
| `segment_meta.py` | Segment metadata recording (`SegmentRecorder`, including MRTE attention capture) and C2 event generation (`C2Stream`) |
| `cues.py` | `cues` events: MRTE Viterbi (revision 1), phone→vowel mapping, the MFA subprocess client (`MfaClient`) and per-stream cue handling (`CueStream`). Standard library and numpy only |
| `mfa_worker.py` | MFA subprocess (kalpy in-process alignment, CPU, beam 10); one JSON object per line on stdin/stdout |
| `gsv_shared.py` | The GSV phone tables, `is_phone`, the sample rate and repo paths shared by `cues.py`, `mfa_worker.py`, `tts_runtime.py` and `serve_tts.py`. Standard library only |
| `requirements-mfa.lock` | Explicit Linux Conda artifact URLs and MD5 hashes for the MFA subprocess environment |
| `test_*.py` | Unit tests with a fake engine and a fake MFA subprocess |
| `deploy/` | Docker deployment: `Dockerfile`, `compose.yaml`, `deploy.sh` |

## Endpoints

| Endpoint | Format |
|---|---|
| `POST /speech_stream` | C2 speech stream; the response is `application/x-ndjson`, one C2 event per line |
| `GET /health` | Service status; without a valid token it holds only `status` |
| `GET /references?character=&language=[&model_profile=]` | The `id`, duration and text of each clip in that voice's reference bank, and `default_reference_id` |
| `GET /reference_audio?character=&language=&id=[&model_profile=]` | The WAV of one reference clip |
| `GET /voices` | Installed voices: `{"voices":[{"voice_id","version","languages":[…],"bytes"}]}` |
| `PUT /voices/<voice_id>` | Uploads and installs a voice pack; see below |

## Voice packs

A character's voice is a voice pack `<voice_id>-<version>.endfield-voice`: an uncompressed POSIX tar whose first member is `voice.json`; the other members are regular files only, exactly the files `voice.json` lists:

```text
voice.json
<lang>/s1.ckpt          AR half-precision weights
<lang>/s2.pth           only when the language has a v5dev profile
<lang>/ref/<id>.wav     reference clip, 3–9 s, mono 16 bit
```

```json
{
  "schema": "endfield-voice-pack/v1",
  "voice_id": "si",
  "version": "20261130.1",
  "gpt_sovits_commit": "1b47ca07",
  "base": {"gsv-v5-pretrained/s2Gv5turbo.pth": "<sha256>"},
  "languages": {
    "zh": {
      "s1": {"file": "zh/s1.ckpt"},
      "s2": {"file": "zh/s2.pth"},
      "game_lexicon": true,
      "references": [{"id": "…", "file": "zh/ref/<id>.wav", "text": "…", "duration_s": 4.2}],
      "default_reference_id": "…",
      "profiles": {
        "":    {"variant": "v5turbo", "postprocess": "fix", "inference_parameters": {"temperature": 0.7, "top_k": 5, "text_split_method": "cut3", "sample_steps": 4, "cfg_rate": 0}},
        "dev": {"variant": "v5dev",   "postprocess": null,  "inference_parameters": {}}
      }
    }
  }
}
```

- `voice_id` matches `^[a-z0-9_-]{1,64}$` and `version` matches `^[0-9A-Za-z._-]{1,32}$`; the keys of `languages` are one or both of `zh` and `ja`; `gpt_sovits_commit` is recorded, not compared.
- `base` lists the shared base models the pack depends on (relative to GPT-SoVITS's `pretrained_models`) with the sha256 computed at export; the service only checks that these files exist and does not compare the sha256. Base models are installed with the service, not shipped in packs.
- The keys of `profiles` match `^[a-z0-9_-]{0,32}$`, and the default profile `""` is required. `default_reference_id` must be the `id` of one of the `references`.

The body of `PUT /voices/<voice_id>` is the pack itself, with a `Content-Length`. The service writes it to `<TTS root>/voices/.incoming/`, checks the format of `voice.json` (names, paths and fields, as above), that the pack's members are exactly the files `voice.json` lists, and that the base models listed in `base` exist on the service, then, under the GPU lock, evicts the voice's resident models, moves the new directory to `<TTS root>/voices/<voice_id>/`, and deletes the old directory and the uploaded tar. One pack installs at a time.

| Status | Body | Reason |
|---|---|---|
| 200 | `{"voice_id","version","languages":{"zh":{"profiles":["","dev"]}},"bytes"}` | Installed; `bytes` is the size of the installed directory |
| 400 | `{"error":"invalid_pack","detail":…}` | Not a tar, or members or `voice.json` out of format |
| 400 | `{"error":"voice_id_mismatch","detail":…}` | The URL's `voice_id` differs from the one in `voice.json` |
| 409 | `{"error":"base_mismatch","detail":<base model paths>}` | The service lacks a base model listed in `base` |
| 411 | `{"error":"length_required"}` | No `Content-Length` |
| 413 | `{"error":"too_large"}` | Over 4 GiB |
| 503 | `Busy` | Another pack is being installed |
| 507 | `{"error":"disk_full"}` | Less free space than 2 × length + 256 MiB |

## Voices, profiles and post-processing

The registry is derived from the installed voices: one entry per profile of each language, keyed `<voice_id>:<language>`, or `<voice_id>:<language>@<profile>` for a non-default profile; a request's `character` is the `voice_id` and its `model_profile` selects the profile. The `registry` of `/health` is this registry, with entries `{variant, postprocess, inference_parameters, game_lexicon, default_reference_id, version}`:

- `variant`: `v5dev` (32 steps, cfg 1.3; SoVITS is the pack's s2) or `v5turbo` (4 steps, cfg 0; SoVITS is the base `s2Gv5turbo.pth`). Both run the pack's s1 as the AR.
- `inference_parameters`: `temperature`, `top_k`, `sample_steps`, `cfg_rate`, `text_split_method`. A request's `inference_overrides` replaces the first four key by key; a value out of range gets HTTP 422.
- `postprocess`: `fix` or `null`. A request's `postprocess` (`fix` or `none`) wins.

An installed voice is ready to use; there is no separate acceptance switch. The `engine` of `speech.begin` carries the `variant`, `voice_id`, `version` and `postprocess` actually used.

The service records the model it loaded last (`voices/.last-loaded.json`). At the next start it loads that one in the background and synthesizes one short warm-up line, so the first request does not wait for a load. It preloads only one: a preload holds the GPU lock, and more loads would make a waiting request start later.

## Connection and token

- At startup the service reads the token from the file named by the environment variable `AAC_TTS_TOKEN_FILE`, and refuses to start when it is not set. The file is opened with `O_NOFOLLOW` and checked with `fstat`. The service refuses to start when the file is missing, empty, a symlink, not owned by the current user, or has any group/other permission bit.
- HTTP and WebSocket requests are checked for `Host` first. Only `127.0.0.1`, `localhost` and `[::1]` (optionally with a port) are accepted. Other values get HTTP 400 (`{"detail":"Invalid host header"}`); a WebSocket is closed with 1008 before accept. With the environment variable `AAC_TTS_REMOTE=1`, any `Host` is accepted.
- Except `GET /health`, every HTTP request and every WebSocket must carry `Authorization: Bearer <token>`; the token is compared in constant time. A missing or wrong token gets HTTP 401 (`{"detail":"Unauthorized"}`); a WebSocket is closed with 1008 before accept and no stream starts.

## Mouth cues

`/speech_stream` sends `speech.begin` first. Then, for each sentence fragment, it sends `segment`, that segment's `audio`, and that segment's revision 1 `cues`, in that order.

C2 is not limited to GPT-SoVITS (validator `protocol/C2-speech-stream/validate.py`):

- `speech.begin.engine.kind` is required and is a non-empty string; this service sends `gsv`. `engine.provider` is optional and is a string naming where the engine comes from.
- Only when `kind` is `gsv` must a `segment` carry `semantic_tokens` and `token_hop_samples`, with `token_hop_samples` 1920 and `speech_samples` equal to `1920 × semantic_tokens`. Other engines' `segment` lines omit both.
- `cues.source` is one of `mrte-attn`, `mfa`, and, for other engines, `viseme` (mouth-shape events the engine reports), `char-align` (character-level time alignment), `phoneme-align` (phoneme-level time alignment).

| revision | source | Method | `confidence` |
|---|---|---|---|
| 1 | `mrte-attn` | During synthesis a hook on `enc_p.mrte.cross_attention` takes the target sentence's attention; a monotonic Viterbi finds each phone's frame span (head 0 for Chinese, the mean of the 4 heads for Japanese; pauses only at fragment edges and punctuation). One frame is 960 samples | The phone's mean attention over its frames, [0,1] |
| 2 | `mfa` | `mfa_worker.py` runs MFA alignment on the speech part of the segment (without the tail silence) and maps the result back to GSV phones. Beam 10 only; a failed alignment is not retried | 1.0 |

- MFA is enabled only when `AAC_MFA_PYTHON` is set (see [Deploying the voice service](../guides/tts-deploy.en.md)). Revision 2 is sent when the MFA reply arrives and can fall between lines of later fragments. The client replaces a segment's cues as a whole with the higher revision.
- After synthesis ends, the service waits at most 5 more seconds for the MFA replies this stream has submitted, then sends `complete`. When a segment's reply did not arrive, `cues_complete` is `false`, and replies arriving later are dropped. `complete.result.cue_warnings` lists the segments without revision 2: `error` is `beam` (beam 10 failed), `mfa_timeout` (timed out), or another error the MFA subprocess reported. Those segments have revision 1 only.
- Segments that mix in English: GSV splits the text into parts by language. The service records each part's language and phone span, used only inside the service and in the MFA request, not in the C2 `segment`. The MFA transcript has one `<unk>` per English part, absorbed by the acoustic model's `spn` phone; there are no revision 2 cues during English. MRTE treats English phones as ordinary phone columns, not as silence.
- Both revisions emit only phones present in `protocol/C2-speech-stream/phone-vowel-map.json`, with `vowel` and `weight` from the table. Spans are clipped to the segment's speech range; empty spans are dropped.
- `seq` is assigned and queued under one lock, so `seq` still rises in output order when the synthesis thread and the MFA reply threads interleave.
- The service checks each fragment: the phones the vocoder consumed match the recorded text segment; the fragment's sample count equals `1920 × semantic tokens + tail silence`; the MRTE attention shape matches. On a mismatch the stream ends with `cancelled{reason:"error"}` and sends no wrong metadata.

## Cancellation

After the client disconnects, synthesis stops at the next write, before the next semantic token (`ar_predict_layer` in each T2S step), or before the next CFM step. It then releases the GPU lock and the next queued request starts. Work already queued on the GPU runs to completion first. Late MFA replies are dropped.

## MLX gsv service

`voice/mlx/gsv_mlx_server.py` runs gsv.cpp's models with MLX on Apple Silicon, with the same HTTP API and command line as gsv.cpp's `gsv_server` (`GET /health`, `GET /set_gpt_weights`, `POST /tts`). Its packages install from `voice/mlx/requirements.lock` (Python 3.12):

```sh
cd voice/mlx && python -I gsv_mlx_server.py --models <gsv base directory> [--port 9880] [--sidecar 127.0.0.1:9882] [--token <token>] [--allow-path <dir>]
```

`--models` is the gsv base directory: the base GGUFs (`gsv-bert-f16.gguf` and the rest) in it, each voice in `voices/<name>/manifest.json` beside them. `--sidecar` points at an already running gsv.cpp text sidecar (`tools/text_sidecar.py`); this service does not start it. With a non-empty `--token`, every request but `/health` must carry `Authorization: Bearer <token>`; a `--host` other than loopback needs a token. `ref_audio_path` must lie under one of the `--allow-path` directories, or, when none is given, under the working directory or `<system temporary directory>/gsv_refs`. `--device` takes only `gpu` and `gpu:0`. Only voices whose manifest has `version` `v5turbo` are served. agentd connects to it as the voice provider `gsv_api`: `--voice-provider gsv_api --tts_api-url http://127.0.0.1:9880`.

## The local Breeze engine

The setting `voice_provider` defaults to `breeze_cpp`; its other values are `gsv_cpp` (the local gsv.cpp), `gsv_api` (a standard GPT-SoVITS API), `openai_speech` (an OpenAI-compatible API) and `gsv_remote` (the service above). Breeze does not use the service above: agentd starts `breeze-server` on this machine. It is Breeze-TTS-2.cpp with the patches in `voice/breeze/patches/` applied, ships in the component `voice.breeze` (see [Components and installation](../components.en.md)), and carries no model. The code is in `agent/agentd/voice/`: `providers/breeze_cpp_proc.py` (the process), `providers/breeze_cpp.py` (synthesis), `breeze_models.py` (model library), `references.py` (reference clips), `tuning.py` (per-character parameters), `clauses.py` and `spoken.py` (clause cutting and rewriting).

Breeze also runs on a Breeze server the user runs (an official Breeze-TTS-2.cpp `breeze-server` release, or the one another product ships): `voice_provider` `breeze_api` speaks to the service record `tts_breeze` (off by default, `http://127.0.0.1:8090`), given to agentd as `--tts_breeze-url` with its own saved token; a path in the address prefixes every route. It sends the same requests as the built-in engine and shares its reference clips, the per-character Breeze parameters and `default_for` `breeze_cpp`, but starts, loads and unloads nothing. The server is ready when its `GET /health` answers 200, unless the body says `"loaded": false`. A restarted server forgets the voice ids it gave: a 404 to `/v1/audio/speech` registers the clip again and asks once more. Without `--tts_breeze-url` the reason is `not_configured:breeze_api`.

### Process

- One `breeze-server` serves every character: switching between two characters that both use Breeze keeps the provider and its process. Without `--breeze-server` the reason is `not_configured:breeze_cpp`; with the engine but no current model it is `breeze_model_absent` (the only one for which the shell asks to download or import a model in Features › Voice); a character without a usable reference clip gets `unsupported:no_reference`. In each case no process starts and the character gives text only.
- Each start picks a free loopback port and a new random token; every route, `/health` included, takes `Authorization: Bearer <token>`. The process gets agentd's `--parent-pid` and exits when agentd does. `--parallel 1` makes it run one request at a time, and `--split-chars 0` makes it synthesize a clause whole instead of cutting it again. Its output is appended to `breeze_cpp/logs/server.out` in the state directory, and emptied at the next start once larger than 1 MiB.
- `breeze-server` loads its model by itself; it is ready when `/health` answers `loaded: true`, within 300 seconds at most. After an exit it restarts following a wait that starts at 1 second, doubles each time and tops out at 30 seconds. It stays failed until the next `start()` after 5 crashes in a row (a crash after 60 seconds ready does not count as in a row), after 300 seconds without becoming ready, or when the program cannot start. The failure reason is `crash_loop`, `server_not_ready` or `server_unavailable`, reported by a line as `engine_failed:<reason>`.
- Muting stops the process and unmuting starts it again. When she is hidden the process stops at once if no line is being synthesized, else 30 seconds after the line ends; showing her does not start it, and her first line to be voiced after (also while a turn is still writing its reply) does. Otherwise it stops after 120 seconds without speech, `gsv_cpp`'s processes after 600.
- A change of the current model stops the process and, if it was running, starts it on the new model (a graphics card may not hold two models). After a model change the voice is probed again: starting, then ready or failed. With no current model her voice is rebuilt as text only (`breeze_model_absent`) and rebuilt again once a model is current. Following the current model runs under the same lock as a voice rebuild.
- Slow machine: `voice_slow` in `GET /capabilities` is set under `breeze_cpp` too, from one `breeze-server --list-devices` run, by the same rule as gsv.cpp (`gsv_cpp_proc.slow_card`): slow on the CPU, or on a card that is neither a discrete NVIDIA GPU nor Apple silicon. A first launch turns voice off on a slow machine.

### Model library

The models are the three GGUF files `breeze_models.json` lists (`q8_0`, the default, `q4_k` and `f16`), each with its byte count, its sha256 and its estimated memory on this machine (RAM on macOS, graphics memory on Windows; about 3.8 GiB and 4.7 GiB for `q8_0`). The files are `voice-models/breeze/<id>/model.gguf` in the local support directory; `models.json` beside them records the installed models and the current one.

- Download: it starts only when `POST /voice/models/download` asks. The one an agentd stopped in the middle of goes on at the next start with the voice plug-in on (`voice-models/breeze/downloading` names the model; a cancel removes it). A download and an import share one job slot, so one runs at a time; while one runs, both answer `409 busy`. The setting `voice_model_source` picks the source: `huggingface`, `hf_mirror` (hf-mirror.com), or `auto` (the default), which takes Hugging Face when it answers a HEAD within 5 seconds and the mirror otherwise. The address is pinned to the catalog's commit. Free disk space is checked first, and the download resumes from what is on disk; `POST /voice/models/cancel` stops it and keeps the partial file. Once downloaded the file's sha256 is computed once; on a mismatch the file is deleted and the failure reason is `sha_mismatch`. The other reasons are `disk_space`, `download` and `error:<exception type>`.
- Import: `POST /voice/models/import` copies a non-empty `.gguf` file in the background and leaves the original; the id is `imported-<8 hex digits>`. It answers `202 {"job": ...}` at once; the job's state is `importing`, and its progress is read from `GET /voice/models` as a download's is. The copy is an APFS clone when possible, else a copy block by block. Free disk space is checked first (the failure reason is `disk_space`); `POST /voice/models/cancel` stops it and deletes the partial copy. Its sha256 is not checked, and its estimated memory is the file size plus a margin (0.5 GiB on macOS, 1.3 GiB on Windows).
- Choose and delete: the first installed model becomes current by itself; `POST /voice/models/activate` changes the current model and `DELETE /voice/models/<id>` deletes one: a current model stops being current and the process stops and lets go of its file first, then the folder goes, and only then the entry leaves `models.json`; when a file cannot be removed (on Windows, one still open) the entry stays and the route answers `500 delete_incomplete`. Changing the current model, installing the first one and deleting run one at a time, so the process takes models in the order `models.json` was written. When a switch or a model change rebuilds the voice, the old voice is closed: the line it speaks and its queued clauses are cut, and its process never starts again. `DELETE /voice/base` and `DELETE /voice/base/old/<version>` also answer `500 delete_incomplete` when a file stays. Whenever the current model changes, agentd (`follow_breeze_model` in `daemon/start_voice.py`) makes a running Breeze voice use the new one, or, with none left, rebuilds it as text only.
- `GET /voice/models` answers the catalog's and the imported models, the download's progress and the current model.

### The GPT-SoVITS base model

The local gsv.cpp (`gsv_cpp`) runs on the shared base model; its download and checks are in [agentd](agentd.en.md). 管理模型 on the settings' 功能 › 语音合成 lists two groups whichever engine is picked: the Breeze models, and the GPT-SoVITS base model's current version and old versions; the model download source serves both.

- `GET /voice/base` returns `{state, fraction, bytes_done, bytes_total, reason, version, variant, in_use, old}`: `version` is the manifest version, `variant` the synthesis profile, `in_use` true while the running engine is `gsv_cpp`, and `old` the `[{version, bytes}]` of the other version directories under `<support dir>/voice-base/` (left behind once the app ships a new manifest; `bytes` is the size of their files).
- `DELETE /voice/base` deletes the current version's directory and answers `409 busy` while a download or import runs. While `gsv_cpp` runs, the base model first reads absent and the voice is rebuilt as for deleting the current Breeze model, which stops the old processes (Windows cannot delete an open file), and only then do the files go; replies are text only until it is downloaded or imported again.
- `DELETE /voice/base/old/<version>` deletes one old version directory; a name that is not a plain directory name answers `400 invalid_payload`, the current version `409 current`, a missing one `404 unknown_version`.
- Both deletes answer `GET /voice/base` as it is after them. Replacing is a delete, then an import or download: an import copies only the files that are missing or of the wrong size anyway.

### Reference clips

Breeze clones a voice from a reference clip (24 kHz mono WAV plus the exact words it says). Each clip is registered with `breeze-server` once per process run (`POST /v1/voices`, keyed by path, modification time and text).

- The package's: `components.voice.model.languages.<language>.references` of the character package, read only. A clip may carry `default_for`, the providers that take it as their default (see the [character package contract](../../protocol/character-library/README.md)).
- The user's: `<library>/user/<character>/imports/voice-refs/<user-xxxxxxxx>/` holds `audio.wav` (24 kHz 16-bit mono) and `ref.json` (words, language, duration). `imports/` outlives a package update, and an exported package leaves it out. The page decodes the chosen file (WAV, MP3, M4A, OGG or FLAC) itself and posts its samples, 24 kHz 16-bit mono, as base64. An upload must be 2 to 30 seconds long and have non-empty words; its failure reasons are `too_short`, `too_long` and `no_text`.
- The current clip: only the clips in the voice's language count, the package's first, the user's after. The default is the first package clip whose `default_for` has `breeze_cpp`, else the first clip. The character's Breeze parameters may hold a `reference_id`; the clip it names is the current one while it exists, else the default is. Deleting the chosen user clip clears the choice.
- With no clip at all the reason is `unsupported:no_reference` and the character gives text only under Breeze. For the on-screen character, adding her first clip or deleting her last makes her voice rebuild.
- Routes: `GET /characters/<id>/voice/references?language=`, `POST` on the same path, and `DELETE /characters/<id>/voice/references/<ref id>`; `language` is `zh` or `en`.

### Emotion, parameters and seed

Each request (one clause, or a group of them; see Clauses and inline sounds below) is one `POST /v1/audio/speech` whose form carries `text`, `instruction`, `cfg_scale`, `seed` and `voice_id`, and `temperature` and `top_k` when set.

- A clause with no emotion, or `calm`, is a plain clone: an empty `instruction` and `cfg_scale` 1. Any other emotion takes an instruction: the Chinese table when the clause's text language starts with `zh`, else the English one; the character's own entry for it comes first (at most 200 characters each), else the built-in one in `breeze_instructions.json`. `cfg_scale` is the character's emotion strength, 1.5 when unset, from 1 to 3 in steps of 0.1.
- `seed` is the character's when set, else a new random one for each request, so that `breeze-server`'s own fixed seed does not make every line sound alike.
- A character's Breeze parameters are saved under `breeze` in `voice-tuning.json` in the state directory, by `GET`/`PUT /characters/<id>/voice/breeze`: `reference_id`, `emotion_strength`, `temperature` (0.1 to 2), `top_k` (1 to 100), `seed` (0 to 2^31−1) and `instructions`; `GET` also answers the engine's defaults.

### Clauses and inline sounds

`ClauseSplitter` in `clauses.py` cuts a reply; the provider's `ENGINE_INFO` entry (`breeze`) says whether for a Breeze voice, whose clauses `spoken_breeze` rewrites, or for another, whose `spoken_zh` does.

- Under `breeze` a clause ends at a sentence end; where the emotion marker changes (what comes before the change is a clause of its own, with no minimum length, and a change that falls inside an inline sound moves to before it); and, once the clause is longer than 60 characters, at its last pause before 60 (`，、；：,;:`, a `,` or `:` between digits is none), else at its first pause after 60; closing quotes and brackets right after the pause stay with the clause. Quotes after a sentence end, straight `"` and `'` too, are part of it. At a sentence end or that pause, a clause shorter than the minimum (5 for Chinese, 4 for Japanese, 12 for English, not counting punctuation and spaces) joins the next one; what is left when the reply ends, if only punctuation and spaces, is no clause of its own.
- `spoken_breeze` does not turn English words into Chinese or spell letters out: all-caps words and single letters stay as written, and only a word that holds a digit has its digits and separators read out. The other rewrites are those of `spoken_zh`: times (hours up to 24, minutes up to 59; `1:02:03` reads `1小时02分03秒`, and `50:50` is no time), decimals, all-digit numbers with two or more points (`127.0.0.1` reads `127点0点0点1`), currencies (`$1,299` reads `1299美元`), units (a two- or four-digit multiple of ten followed by `s` is a decade, `90s` reads `90年代`; any other number followed by `s` is seconds) and file names. A lone `*` between two spaces or two letters or digits reads 乘, a `#` after a letter (C#) reads sharp (升 under `spoken_zh`), and other `*`, `#` and backticks go; card suits read 黑桃, 红桃, 梅花 and 方块, `★` and `☆` read 星 and a run of N reads N星, and other emoji and symbols go. The rewrite is used when it still holds a letter, a digit or a Han character.
- For a Breeze line, the first clause is requested alone and at once. Later clauses wait in the queue until the audio still to play, estimated by the clock, falls under 3 seconds, the reply ends, or waiting can no longer grow the group (another emotion or text language, prepared audio, or 20 seconds of estimated speech); then the consecutive clauses at the head of the queue with the same emotion and text language go as one request, so the model keeps the intonation and pauses between them. Each clause is still its own C2 stream: its end is estimated as `_estimated_samples` times the speaking rate learnt in this session, and it is cut 60 ms into the first silence of at least 120 ms from 0.85 times that estimate on, else, at 1.6 times, in the quietest 10 ms since. A later clause of the group leaves the queue only when its audio begins, so cuts follow the usual rules. The last clause of a group is followed by silence: 0.15 s after a comma-like mark, 0.4 s after a sentence end, 0.5 s after an ellipsis and 0.25 s otherwise; none once the line has ended and the queue is empty.
- Inline sounds are the allow-list `SOUNDS` in `brain/markers.py`: `[笑]`, `[叹气]`, `[咳嗽]`, `[清嗓子]`, `(laugh)`, `(sigh)`, `(cough)` and `(clears throat)`; any other bracketed text is plain text, and an allow-listed tag followed by `(...)` is no Markdown link. A tag inside inline code is no sound: the user sees it as written, and synthesis reads the words inside it without the brackets. Only when the provider is `breeze_cpp` or `breeze_api` and the setting `voice_inline_sounds` (on by default, read for each line) is on do they stay in the clauses sent to synthesis, and the persona prompt gains one sentence (one for Simplified Chinese and one for English as the reply language, none for Japanese) telling the model it may write them now and then; otherwise they are removed from the clauses. The text the user reads holds them only inside code.

### Languages

Breeze speaks `zh` and `en` only. When the voice's language is another (such as `ja`), the reason is `unsupported:language_unsupported` and the character gives text only; the user can switch to GPT-SoVITS in **Features › Voice**.

### Graphics memory hand-off to local motion generation

On Windows `daemon/start_motion.py` builds a `VramHandoff` when all of these hold: the `motion_generation` plug-in is on, `--motion-url` is a loopback address with no `--motion-ssh-host`, the provider is `breeze_cpp`, and `--breeze-server` is set. Each `generate` of motion generation first takes a `hold`: while the voice plug-in is off (read at each first hold, as it can be turned on at runtime) it lists and unloads nothing; otherwise `breeze-server --list-devices` is read once, and when the card it runs on (the first discrete GPU, else the first integrated one) has at most 8.5 GiB in total, the Breeze model is unloaded: the clause being synthesized finishes first (waiting at most 5 seconds), then the process stops with reason `unloaded`, and a line that comes meanwhile waits for the load, or expires and fails as `engine_not_ready`. It is unloaded while muted too, and neither an unmute nor a Breeze voice built during the hold starts it. A device listing that fails counts as a small card and is read again at the next hold. When `generate` ends or times out the model is loaded again; with overlapping holds the last release loads it. The load restores the state from before: a process that ran, was asked to warm up meanwhile or has a line waiting starts with a new idle timer; one that was stopped, or was muted, hidden or idled out meanwhile, stays stopped. macOS has no hand-off. `connections.tts.unloaded` in `/diag/state` says whether the model is unloaded.

### Conflicting requests

`breeze-server` runs one request at a time: after a clause is cut short it may still be finishing the previous one, and a new request then gets 409. agentd sends it again every 0.1 seconds for up to 1.5 seconds and fails with `http_409` only if it is still 409; any other non-200 status fails at once as `http_<status>`, with the first 200 characters of the body logged. A stream that does not end with its last chunk (`breeze-server` drops the connection when generation fails) is `bad_stream`; 120 seconds without a byte is `unreachable` and marks the process unresponsive until its `/health` answers `loaded` again.

## Tests

The unit tests need numpy only, not torch or kalpy:

```sh
cd voice/tts-service && ../../agent/.venv/bin/python -I -m unittest discover -s . -p 'test_*.py'
```
