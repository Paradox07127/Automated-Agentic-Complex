# 语音合成服务

[English](voice.en.md) · [文档索引](../README.md)

## 概述

`voice/tts-service/` 是基于 GPT-SoVITS 的 HTTP 语音合成服务，跑在带 NVIDIA GPU 的 TTS 主机上。agentd 通过 `POST /speech_stream` 发送待合成文本。部署和连接见[部署语音服务](../guides/tts-deploy.md)。

## 文件

| 文件 | 内容 |
|---|---|
| `serve_tts.py` | FastAPI 服务。`python serve_tts.py [port] [--listen-address ADDR]`，默认端口 9888、地址 `127.0.0.1` |
| `auth.py` | 读令牌文件；ASGI 中间件 `TokenAuth` 检查 `Host` 和 Bearer 令牌 |
| `model_residency.py` | 最多驻留 3 个运行时，满了换出最久没用的。载入前检查 GPU 剩余显存：ws 登记了共享作业（`AAC_TTS_GPU_JOB`）时留 8 GiB 给别的作业，否则留 512 MiB；不够时按最久没用的顺序换出驻留的运行时再试，都换出仍不够才回 HTTP 503 |
| `postprocess.py` | `fix` 后处理（只用 numpy）：压 5–12 kHz 的电音谱线，最后一个片段再裁尾音 |
| `voice_packs.py` | 声线包：校验上传的包并解到 `<TTS 根目录>/voices/`，从已装声线推出注册表。只依赖标准库 |
| `tts_runtime.py` | 从一个已装声线的一种语言载入权重并合成；装上 `SegmentRecorder`。v5turbo 声线共用底模 SoVITS、BERT、HuBERT 和声码器：`game_lexicon` 相同的 v5turbo 声线共用一个运行时，换声线或语言时 `Runtime.switch` 把那个声线的 AR 权重原地拷进已载入的模块（约 0.07 s），加速 AR 已捕获的 CUDA graph 继续用。v5dev 声线各有自己的运行时 |
| `segment_meta.py` | 片段元数据记录（`SegmentRecorder`，含 MRTE 注意力抓取）和 C2 事件生成（`C2Stream`） |
| `cues.py` | `cues` 事件：MRTE Viterbi（revision 1）、phone→元音映射、MFA 子进程客户端（`MfaClient`）和每条流的 cue 收发（`CueStream`）。只依赖标准库和 numpy |
| `mfa_worker.py` | MFA 子进程（kalpy 进程内对齐，CPU，beam 10），stdin/stdout 一行一个 JSON |
| `gsv_shared.py` | `cues.py`、`mfa_worker.py`、`tts_runtime.py`、`serve_tts.py` 共用的 GSV phone 表、`is_phone`、采样率和仓库路径。只依赖标准库 |
| `requirements-mfa.lock` | MFA 子进程环境的 Linux Conda 显式工件 URL 和 MD5 清单 |
| `test_*.py` | 单测，用假引擎和假 MFA 子进程 |
| `deploy/` | Docker 部署：`Dockerfile`、`compose.yaml`、`deploy.sh` |

## 端点

| 端点 | 格式 |
|---|---|
| `POST /speech_stream` | C2 语音流，响应 `application/x-ndjson`，每行一个 C2 事件 |
| `GET /health` | 服务状态；无有效令牌时只含 `status` |
| `GET /references?character=&language=[&model_profile=]` | 该声音参考音库的 `id`、时长和文本，以及 `default_reference_id` |
| `GET /reference_audio?character=&language=&id=[&model_profile=]` | 一条参考音的 WAV |
| `GET /voices` | 已装声线：`{"voices":[{"voice_id","version","languages":[…],"bytes"}]}` |
| `PUT /voices/<voice_id>` | 上传并安装一个声线包，见下文 |

## 声线包

一个角色的声线是一个声线包 `<voice_id>-<version>.endfield-voice`：未压缩的 POSIX tar，第一个成员是 `voice.json`，其余成员只有普通文件，正好是 `voice.json` 列出的那些文件：

```text
voice.json
<lang>/s1.ckpt          AR 半精度权重
<lang>/s2.pth           只在该语言有 v5dev 档位时有
<lang>/ref/<id>.wav     参考音，3–9 s，单声道 16 bit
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

- `voice_id` 匹配 `^[a-z0-9_-]{1,64}$`，`version` 匹配 `^[0-9A-Za-z._-]{1,32}$`；`languages` 的键是 `zh`、`ja` 中的一个或两个；`gpt_sovits_commit` 只记录，不比对。
- `base` 列出包依赖的共用底模（相对 GPT-SoVITS 的 `pretrained_models`）和它们的 sha256。底模随服务装，不进包。
- `profiles` 的键匹配 `^[a-z0-9_-]{0,32}$`，必须有默认档位 `""`。`default_reference_id` 必须是 `references` 里的一个 `id`。

`PUT /voices/<voice_id>` 的 body 是包本身，必须带 `Content-Length`。服务把它写到 `<TTS 根目录>/voices/.incoming/`，校验成员、每个文件的 sha256 和字节数、`voice.json` 的格式和 `base`（底模的 sha256 按路径、大小、修改时间缓存在 `voices/.base-sha256.json`），然后在 GPU 锁下逐出这个声线的常驻模型，把新目录换成 `<TTS 根目录>/voices/<voice_id>/`，删掉旧目录和上传的 tar。同一时间只装一个包。

| 状态 | body | 原因 |
|---|---|---|
| 200 | `{"voice_id","version","languages":{"zh":{"profiles":["","dev"]}},"bytes"}` | 装好；`bytes` 是装好的目录大小 |
| 400 | `{"error":"invalid_pack","detail":…}` | 不是 tar、成员或 `voice.json` 不合格式、sha256 或字节数不符 |
| 400 | `{"error":"voice_id_mismatch","detail":…}` | URL 的 `voice_id` 和 `voice.json` 的不同 |
| 409 | `{"error":"base_mismatch","detail":<底模路径>}` | 服务缺少 `base` 里的底模，或 sha256 不符 |
| 411 | `{"error":"length_required"}` | 没有 `Content-Length` |
| 413 | `{"error":"too_large"}` | 超过 4 GiB |
| 503 | `Busy` | 另一个包正在安装 |
| 507 | `{"error":"disk_full"}` | 空闲空间不到 2 × 长度 + 256 MiB |

## 声音、档位和后处理

注册表由已装声线推出：每种语言的每个档位一项，键是 `<voice_id>:<language>`，非默认档位是 `<voice_id>:<language>@<profile>`；请求的 `character` 是 `voice_id`，`model_profile` 选档位。`/health` 的 `registry` 就是它，条目是 `{variant, postprocess, inference_parameters, game_lexicon, default_reference_id, version}`：

- `variant`：`v5dev`（32 步，cfg 1.3，SoVITS 用包里的 s2）或 `v5turbo`（4 步，cfg 0，SoVITS 用底模 `s2Gv5turbo.pth`）。两者的 AR 都用包里的 s1。
- `inference_parameters`：`temperature`、`top_k`、`sample_steps`、`cfg_rate`、`text_split_method`。请求的 `inference_overrides` 按键替换前四个，越界回 HTTP 422。
- `postprocess`：`fix` 或 `null`。请求的 `postprocess`（`fix` 或 `none`）优先。

装上的声线就能用，没有另外的验收开关。`speech.begin` 的 `engine` 带实际用的 `variant`、`voice_id`、`version` 和 `postprocess`。

服务记下最后载入的模型（`voices/.last-loaded.json`）。下次启动时后台载入这一个并合成一句短句热身，之后第一个请求不再等载入。只预载一个：预载持 GPU 锁，多载几个会让排在后面的请求更晚开始。

## 连接与令牌

- 服务启动时从环境变量 `AAC_TTS_TOKEN_FILE` 指的文件读令牌，没设就拒绝启动。文件以 `O_NOFOLLOW` 打开并用 `fstat` 检查：不存在、为空、是符号链接、所有者不是当前用户或有任何 group/other 权限位时，服务拒绝启动。
- HTTP 和 WebSocket 先检查 `Host`，只接受 `127.0.0.1`、`localhost`、`[::1]`（可带端口）。其他值回 HTTP 400（`{"detail":"Invalid host header"}`），WebSocket 在 accept 前以 1008 关闭。环境变量 `AAC_TTS_REMOTE=1` 时接受任意 `Host`。
- 除 `GET /health` 外，所有 HTTP 请求和 WebSocket 都要带 `Authorization: Bearer <token>`，令牌用恒定时间比较。缺令牌或令牌不对时回 HTTP 401（`{"detail":"Unauthorized"}`），WebSocket 在 accept 前以 1008 关闭，不开始任何流。

## 口型 cue

`/speech_stream` 先发 `speech.begin`，再对每个句段片段依次发 `segment`、该段的 `audio` 和该段 revision 1 的 `cues`。

C2 不限于 GPT-SoVITS（校验器 `protocol/C2-speech-stream/validate.py`）：

- `speech.begin.engine.kind` 必填，是非空字符串，本服务发 `gsv`。`engine.provider` 可选，是字符串，标明引擎的来源。
- 只有 `kind` 为 `gsv` 时，`segment` 必须带 `semantic_tokens` 和 `token_hop_samples`，且 `token_hop_samples` 为 1920、`speech_samples` 等于 `1920 × semantic_tokens`。其他引擎的 `segment` 不带这两项。
- `cues.source` 可取 `mrte-attn`、`mfa`，以及给其他引擎用的 `viseme`（引擎给出的口型事件）、`char-align`（字级时间对齐）、`phoneme-align`（音素级时间对齐）。

| revision | source | 方法 | `confidence` |
|---|---|---|---|
| 1 | `mrte-attn` | 合成时在 `enc_p.mrte.cross_attention` 上挂 hook，取目标句的注意力，用单调 Viterbi 求每个 phone 的帧区间（中文用第 0 头，日语用 4 头均值；停顿只放在片段首尾和标点处）。一帧 960 样本 | phone 在其帧上的平均注意力，[0,1] |
| 2 | `mfa` | `mfa_worker.py` 对该段语音部分（不含尾静音）做 MFA 对齐，映射回 GSV phone。只用 beam 10，对不上不重试 | 1.0 |

- MFA 只在设了 `AAC_MFA_PYTHON` 时启用（见[部署语音服务](../guides/tts-deploy.md)）。revision 2 在 MFA 回复到达时发出，可能夹在后面片段的行之间。客户端用 revision 大的整体替换同段的 cue。
- 合成结束后，服务最多再等 5 秒，收齐本条流已提交的 MFA 回复，然后发 `complete`。有段没等到时 `cues_complete` 为 `false`，之后到达的回复丢弃。`complete.result.cue_warnings` 列出没有 revision 2 的段：`error` 为 `beam`（beam 10 对不上）、`mfa_timeout`（超时），或 MFA 子进程报的其他错误。这些段只有 revision 1。
- 混了英文的段：GSV 按语言把文本分成几部分，服务记下每部分的语言和 phone 区间，只用在服务内部和 MFA 请求里，不进 C2 的 `segment`。MFA 的 transcript 里每个英文部分写一个 `<unk>`，由声学模型的 `spn` 音素吸收；英文期间没有 revision 2 的 cue。MRTE 把英文 phone 当作普通 phone 列，不当静音。
- 两个 revision 都只出 `protocol/C2-speech-stream/phone-vowel-map.json` 里有的 phone，`vowel`、`weight` 取表值；区间裁到该段的语音范围，裁空的丢掉。
- `seq` 的分配和入队在同一把锁里，合成线程和 MFA 回复线程交错写出时 `seq` 仍按输出顺序递增。
- 服务在每个片段上核对：vocoder 吃的 phones 与记录的文本段相同；片段样本数等于 `1920 × 语义 token 数 + 尾静音`；MRTE 注意力形状符合。不一致时这条流以 `cancelled{reason:"error"}` 结束，不发错误的元数据。

## 取消

客户端断开后，合成在下一次写出时、下一个语义 token（T2S 每步的 `ar_predict_layer`）之前或下一个 CFM 步之前停下，然后释放 GPU 锁，排队的下一个请求接着做。已经排进 GPU 队列的计算会先跑完。迟到的 MFA 回复直接丢弃。

## MLX 版 gsv 服务

`voice/mlx/gsv_mlx_server.py` 在 Apple Silicon 上用 MLX 跑 gsv.cpp 的模型，HTTP 接口和命令行与 gsv.cpp 的 `gsv_server` 相同（`GET /health`、`GET /set_gpt_weights`、`POST /tts`）。依赖按 `voice/mlx/requirements.lock`（Python 3.12）装：

```sh
cd voice/mlx && python -I gsv_mlx_server.py --models <gsv 底模目录> [--port 9880] [--sidecar 127.0.0.1:9882] [--token <令牌>] [--allow-path <目录>]
```

`--models` 是 gsv 底模目录：里面是底模 GGUF（`gsv-bert-f16.gguf` 等），旁边 `voices/<名字>/manifest.json` 是各声线。`--sidecar` 指向已在运行的 gsv.cpp 文本 sidecar（`tools/text_sidecar.py`），本服务不启动它。`--token` 非空时除 `/health` 外都要带 `Authorization: Bearer <令牌>`；给了 `--allow-path` 时 `ref_audio_path` 必须在其中某个目录下。agentd 以语音来源 `gsv_api` 连它：`--voice-provider gsv_api --tts_api-url http://127.0.0.1:9880`。

## 测试

单测只需要 numpy，不需要 torch 或 kalpy：

```sh
cd voice/tts-service && ../../agent/.venv/bin/python -I -m unittest discover -s . -p 'test_*.py'
```
