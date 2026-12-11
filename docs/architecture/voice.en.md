# Speech synthesis service

[简体中文](voice.md) · [Documentation index](../README.en.md)

## Overview

`voice/tts-service/` is an HTTP speech synthesis service based on GPT-SoVITS. It runs on a TTS host with an NVIDIA GPU. agentd sends text to `POST /speech_stream`. For deployment and connection, see [Deploying the voice service](../guides/tts-deploy.en.md).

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
      "s1": {"file": "zh/s1.ckpt", "sha256": "…", "bytes": 0},
      "s2": {"file": "zh/s2.pth", "sha256": "…", "bytes": 0},
      "game_lexicon": true,
      "references": [{"id": "…", "file": "zh/ref/<id>.wav", "sha256": "…", "bytes": 0, "text": "…", "duration_s": 4.2}],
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
- `base` lists the shared base models the pack depends on (relative to GPT-SoVITS's `pretrained_models`) with their sha256. Base models are installed with the service, not shipped in packs.
- The keys of `profiles` match `^[a-z0-9_-]{0,32}$`, and the default profile `""` is required. `default_reference_id` must be the `id` of one of the `references`.

The body of `PUT /voices/<voice_id>` is the pack itself, with a `Content-Length`. The service writes it to `<TTS root>/voices/.incoming/`, checks the members, each file's sha256 and byte count, the format of `voice.json` and its `base` (base model sha256 values are cached in `voices/.base-sha256.json` by path, size and modification time), then, under the GPU lock, evicts the voice's resident models, moves the new directory to `<TTS root>/voices/<voice_id>/`, and deletes the old directory and the uploaded tar. One pack installs at a time.

| Status | Body | Reason |
|---|---|---|
| 200 | `{"voice_id","version","languages":{"zh":{"profiles":["","dev"]}},"bytes"}` | Installed; `bytes` is the size of the installed directory |
| 400 | `{"error":"invalid_pack","detail":…}` | Not a tar, members or `voice.json` out of format, or a sha256 or byte count differs |
| 400 | `{"error":"voice_id_mismatch","detail":…}` | The URL's `voice_id` differs from the one in `voice.json` |
| 409 | `{"error":"base_mismatch","detail":<base model paths>}` | The service lacks a base model listed in `base`, or its sha256 differs |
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

`--models` is the gsv base directory: the base GGUFs (`gsv-bert-f16.gguf` and the rest) in it, each voice in `voices/<name>/manifest.json` beside them. `--sidecar` points at an already running gsv.cpp text sidecar (`tools/text_sidecar.py`); this service does not start it. With a non-empty `--token`, every request but `/health` must carry `Authorization: Bearer <token>`; with `--allow-path`, `ref_audio_path` must lie under one of those directories. agentd connects to it as the voice provider `gsv_api`: `--voice-provider gsv_api --tts_api-url http://127.0.0.1:9880`.

## Tests

The unit tests need numpy only, not torch or kalpy:

```sh
cd voice/tts-service && ../../agent/.venv/bin/python -I -m unittest discover -s . -p 'test_*.py'
```
