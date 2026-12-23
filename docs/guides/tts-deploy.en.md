# Deploying the voice service

[简体中文](tts-deploy.md) · [Documentation index](../README.en.md)

## Overview

The GPT-SoVITS voice service is an optional service, separate from Agentic Complex.app. The app stores only the service connection, address and token; it ships no image or weights. For the service's structure, see [Speech synthesis service](../architecture/voice.en.md).

By default the port is published only on the service machine's loopback address, and only a loopback `Host` is accepted (`voice/tts-service/auth.py`). Add `--bind` at deployment to open it to other machines; see "Connecting from Agentic Complex". In the container the runtime root is `/srv/tts` (`AAC_VOICE_ROOT`) and the upstream code is in `/opt/GPT-SoVITS` (`AAC_GPT_SOVITS`); `voice/tts-service/deploy/compose.yaml` sets both.

## Preparing weights

You supply the shared base models yourself. Neither the repository nor the image contains them, and nothing downloads them. Character voices are voice packs, uploaded once the service runs (see "Installing voices" below):

```text
<root>/
  weights/
    pretrained_models/          # GPT-SoVITS base models, hubert, roberta, including gsv-v5-pretrained/s2Gv5turbo.pth
    G2PWModel/                  # the polyphone model for Chinese
    models/nltk_data/
    tools/frontend_lexicon.py  # only for voices with game_lexicon enabled
  state/
    tts-token                   # created by deploy.sh when missing
  voices/<voice_id>/            # installed voices, written by PUT /voices/<voice_id>
```

In the container, `weights/` is `/srv/tts` and `state/` is `/srv/tts/state` (both mounted read-only), and `voices/` is `/srv/tts/voices` (writable). Inference configs and debug audio go to `<root>/output/<voice_id>/`.

## Installing voices

Voice packs are for deployment on your own devices only. Do not distribute them or upload them to a public location.

The voice pack format (`<voice_id>-<version>.endfield-voice`) is described in [Speech synthesis service](../architecture/voice.en.md#voice-packs). Import it from a character page in Agentic Complex, or upload it directly:

```sh
curl -X PUT -H "Authorization: Bearer $(cat <root>/state/tts-token)" --data-binary @si-20261130.1.endfield-voice http://127.0.0.1:9888/voices/si
```

The service swaps a pack in only after checking all of it and the base models it depends on; uploading the same `voice_id` again replaces the old version. `GET /voices` lists the installed voices. During an upload, the disk holding `voices/` needs free space of twice the pack size plus 256 MiB.

## Starting

The service machine needs an NVIDIA GPU, a driver that supports CUDA 12.8, Docker Engine, the Compose v2 plugin, the NVIDIA Container Toolkit, and Python 3 to create the token. The `Dockerfile` pins the GPT-SoVITS commit, the CUDA image digest, an Ubuntu apt snapshot and the torch/torchaudio cu128 versions. Python packages install only from `voice/tts-service/requirements-tts.lock`, every file hash-checked; the source-only ones are compiled in the image.

Run from the repository root (or from another directory with the script's full path):

```sh
bash voice/tts-service/deploy/deploy.sh --root /srv/agentic-complex-tts --port 9888
```

`--root` must be a data directory the current user can write; `--port` is the host port. Run it as the non-root service account. The script creates `weights/`, `state/`, `voices/` and `output/`, then builds the image and starts the Compose service. The container runs with the UID/GID of the user who ran the script, so the token file stays owned by the service process user.

When no token exists, the script creates `<root>/state/tts-token` with `secrets.token_urlsafe(32)` and mode 0600; an existing file is left unchanged. The output shows only the file location, not the token. Open the file on that machine and enter the token in Agentic Complex. Keep this `state` directory, and restarting the service needs no new token. At startup the service refuses a token file that is missing, blank, too permissive, owned by another user, or a symlink.

## Connecting from Agentic Complex

In Features › Voice, set **Voice interface** to **Lip Sync Interface**, fill in the address and click **Save**; then fill in **Token** and click **Test Connection**. `GET /health` needs no token; synthesis requests carry `Authorization: Bearer <token>`. For the fields and validation, see the [shell](../architecture/shell.en.md#external-services).

### Same machine: local or address

When the service and Agentic Complex are on the same machine, the address is `http://127.0.0.1:<port>`. You can also open **Advanced** and turn on **Local Command**: Agentic Complex runs the start command, at the same address. Saving it first asks for confirmation, saying what will run.

### Another machine, without opening a port

Keep a forward open yourself, with the same port on both sides, and set the address to `http://127.0.0.1:<port>`. While the forward is down the service shows as unreachable:

```sh
ssh -N -L <port>:127.0.0.1:<port> <host>
```

### Direct LAN connection

Add `--bind 0.0.0.0` (or the IPv4 address of one of the machine's interfaces) at deployment:

```sh
bash voice/tts-service/deploy/deploy.sh --root /srv/agentic-complex-tts --port 9888 --bind 0.0.0.0
```

The script then makes the service accept any `Host`. In Features › Voice, set the address to `http://<service machine address>:<port>`; the token is still required.

## Manual deployment

Without Docker, put the code of `voice/tts-service/` on the TTS host and run `python serve_tts.py [port]` with a Python that has the GPT-SoVITS dependencies installed. Set these before starting:

- `AAC_TTS_TOKEN_FILE`: the token file, for example `<TTS root>/state/tts-token`. To create a token:

  ```sh
  python3 -c "import secrets;print(secrets.token_urlsafe(32))" > <TTS root>/state/tts-token && chmod 600 <TTS root>/state/tts-token
  ```

- `AAC_VOICE_ROOT`: the TTS root, default `/srv/tts`, laid out like `weights/` above. Voices with `game_lexicon` enabled import `frontend_lexicon.py` from `<TTS root>/tools/`.
- `AAC_GPT_SOVITS`: the GPT-SoVITS code directory, default `<TTS root>/GPT-SoVITS`.

Copy `protocol/C2-speech-stream/phone-vowel-map.json` flat into the directory of `serve_tts.py`; the service reads the mapping table from there.

## Windows

On Windows the service installs natively, without Docker. It needs an NVIDIA GPU (8 GB of memory is enough), [uv](https://docs.astral.sh/uv/), Git and the Visual Studio C++ build tools (pyopenjtalk, jieba_fast and opencc compile from source). In PowerShell at the repository root, run:

```powershell
powershell -ExecutionPolicy Bypass -File voice\tts-service\deploy\windows\install.ps1 -Root D:\agentic-complex-tts
```

The script installs Python 3.10 with uv, clones GPT-SoVITS at the pinned commit under `-Root`, installs the packages hash-checked from `voice/tts-service/requirements-tts-windows.lock` (the packages it shares with the Linux lock have the same versions), copies the service files to `<root>\service\`, and, when there is no token, creates `<root>\state\tts-token` readable only by the current user. Run it again to update the service files.

You supply the base models: `pretrained_models` goes to `<root>\GPT-SoVITS\GPT_SoVITS\pretrained_models\`, the G2PW model to `<root>\GPT-SoVITS\GPT_SoVITS\text\G2PWModel\`, and `nltk_data` to `<root>\models\`. Voices with `game_lexicon` enabled also need `<root>\tools\frontend_lexicon.py`. Then start it:

```powershell
<root>\start.ps1 -Port 9888
```

`start.ps1` runs in the foreground and listens only on `127.0.0.1` by default; add `-Bind 0.0.0.0` to open it to the LAN. When Agentic Complex runs on the same machine, choose Address and enter `http://127.0.0.1:9888`.

## MFA (optional)

With the environment variable `AAC_MFA_PYTHON=<mfa-env>/bin/python` set, the service starts one `mfa_worker.py` subprocess with that interpreter at startup. It preloads the Chinese and Japanese gsvlex dictionaries and acoustic models, and all streams share it. Without it, MFA is off and only revision 1 mouth cues are sent.

The acoustic models default to `<TTS root>/models/mfa_root`; `MFA_ROOT_DIR` changes this. The generated dictionaries and FST cache go to `mfa-lexicon/` next to `mfa_worker.py`. The main service process gets no new dependencies: kalpy and MFA are installed only in the subprocess environment, with versions in `voice/tts-service/requirements-mfa.lock`.

## Debugging

With `AAC_TTS_KEEP_FILES=1`, the stream endpoint writes a WAV and `.metrics.json` per request into `output/<voice_id>/`. By default it writes nothing.

## Limits

- The image contains no MFA environment, so a Docker deployment sends only MRTE revision 1 cues.
- The image configures no TLS. With a direct LAN connection the traffic is plaintext, and the token and speech text are visible on the network; use it only on a network you trust.
