# 语音合成服务

[English](voice.en.md) · [文档索引](../README.md)

## 概述

`voice/tts-service/` 是基于 GPT-SoVITS 的 HTTP 语音合成服务，跑在带 NVIDIA GPU 的 TTS 主机上。agentd 通过 `POST /speech_stream` 发送待合成文本。部署和连接见[部署语音服务](../guides/tts-deploy.md)。本机默认的 Breeze 引擎不经这个服务，见[本机 Breeze 引擎](#本机-breeze-引擎)。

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

- `voice_id` 匹配 `^[a-z0-9_-]{1,64}$`，`version` 匹配 `^[0-9A-Za-z._-]{1,32}$`；`languages` 的键是 `zh`、`ja` 中的一个或两个；`gpt_sovits_commit` 只记录，不比对。
- `base` 列出包依赖的共用底模（相对 GPT-SoVITS 的 `pretrained_models`）和导出时算的 sha256；服务只看这些文件在不在，不比对 sha256。底模随服务装，不进包。
- `profiles` 的键匹配 `^[a-z0-9_-]{0,32}$`，必须有默认档位 `""`。`default_reference_id` 必须是 `references` 里的一个 `id`。

`PUT /voices/<voice_id>` 的 body 是包本身，必须带 `Content-Length`。服务把它写到 `<TTS 根目录>/voices/.incoming/`，校验 `voice.json` 的格式（名字、路径和各字段，见上）、包里的成员正好是 `voice.json` 列出的文件、`base` 列出的底模文件在服务上存在，然后在 GPU 锁下逐出这个声线的常驻模型，把新目录换成 `<TTS 根目录>/voices/<voice_id>/`，删掉旧目录和上传的 tar。同一时间只装一个包。

| 状态 | body | 原因 |
|---|---|---|
| 200 | `{"voice_id","version","languages":{"zh":{"profiles":["","dev"]}},"bytes"}` | 装好；`bytes` 是装好的目录大小 |
| 400 | `{"error":"invalid_pack","detail":…}` | 不是 tar、成员或 `voice.json` 不合格式 |
| 400 | `{"error":"voice_id_mismatch","detail":…}` | URL 的 `voice_id` 和 `voice.json` 的不同 |
| 409 | `{"error":"base_mismatch","detail":<底模路径>}` | 服务缺少 `base` 里的底模 |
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

`--models` 是 gsv 底模目录：里面是底模 GGUF（`gsv-bert-f16.gguf` 等），旁边 `voices/<名字>/manifest.json` 是各声线。`--sidecar` 指向已在运行的 gsv.cpp 文本 sidecar（`tools/text_sidecar.py`），本服务不启动它。`--token` 非空时除 `/health` 外都要带 `Authorization: Bearer <令牌>`，`--host` 不是本机地址时必须给令牌。`ref_audio_path` 必须在 `--allow-path` 给的某个目录下，没给时必须在启动目录或 `<系统临时目录>/gsv_refs` 下。`--device` 只接受 `gpu` 和 `gpu:0`。只提供 manifest 里 `version` 为 `v5turbo` 的声线。agentd 以语音来源 `gsv_api` 连它：`--voice-provider gsv_api --tts_api-url http://127.0.0.1:9880`。

## 本机 Breeze 引擎

设置 `voice_provider` 默认是 `breeze_cpp`，其余取值是 `gsv_cpp`（本机 gsv.cpp）、`gsv_api`（标准 GPT-SoVITS 接口）、`openai_speech`（OpenAI 兼容接口）、`gsv_remote`（上文的服务）。Breeze 不经上文的服务：agentd 在本机起 `breeze-server` 合成。它是 Breeze-TTS-2.cpp 打上 `voice/breeze/patches/` 里的补丁后编出的程序，由组件 `voice.breeze` 带（见[组件与安装](../components.md)），不带模型。代码在 `agent/agentd/voice/`：`providers/breeze_cpp_proc.py`（进程）、`providers/breeze_cpp.py`（合成）、`breeze_models.py`（模型库）、`references.py`（参考音）、`tuning.py`（角色参数）、`clauses.py`、`spoken.py`（分句和改写）。

Breeze 也可以跑在用户自己运行的 Breeze 服务上（官方 Breeze-TTS-2.cpp 的 `breeze-server` 发行版，或别的产品自带的那一个）：`voice_provider` 为 `breeze_api` 时连服务记录 `tts_breeze`（默认关，`http://127.0.0.1:8090`），以 `--tts_breeze-url` 交给 agentd，带它自己保存的令牌；地址里的路径加在每个路由前。请求与内置引擎相同，参考音、角色的 Breeze 参数和 `default_for` 的 `breeze_cpp` 也共用，但不起进程、不载入也不卸载模型。服务的 `GET /health` 答 200 即算就绪，除非响应体写着 `"loaded": false`。服务重启后会忘掉它给过的声音 id：`/v1/audio/speech` 答 404 时重新登记参考音，再请求一次。没有 `--tts_breeze-url` 时原因是 `not_configured:breeze_api`。

### 进程

- 所有角色共用一个 `breeze-server`：在两个都用 Breeze 的角色之间切换时，provider 和它的进程都保留。没有 `--breeze-server` 时原因是 `not_configured:breeze_cpp`，有引擎但没有当前模型时是 `breeze_model_absent`（只有这个原因会让外壳提示去「功能 › 语音」下载或导入模型），角色没有可用参考音时是 `unsupported:no_reference`；这三种情况都不起进程，这个角色只出文字。
- 每次启动选一个空闲的回环端口和一个新的随机令牌，所有路由（含 `/health`）都要带 `Authorization: Bearer <令牌>`。进程带 agentd 的 `--parent-pid`，agentd 退出时它跟着退出。`--parallel 1` 让它一次只做一个请求，`--split-chars 0` 让它把一个分句整句合成，不再自己切。输出追加到状态目录的 `breeze_cpp/logs/server.out`，超过 1 MiB 时下次启动清空。
- `breeze-server` 自己载入模型，`/health` 回 `loaded: true` 才算就绪，最多等 300 秒。进程退出后按 1 秒起、每次翻倍、最长 30 秒的间隔重启；连续崩 5 次（就绪满 60 秒后的崩溃不算连续）、300 秒内没就绪或程序起不来时停在失败，直到下次 `start()`。失败原因是 `crash_loop`、`server_not_ready` 或 `server_unavailable`，合成时以 `engine_failed:<原因>` 报出。
- 静音时停进程，取消静音再起。角色被隐藏时：没有句子在合成就立即停，有就等它结束 30 秒后停；显示她不会起进程，隐藏后第一句要出声的话（包括一轮还在写回复时）才再起。其余时候闲置 120 秒后停，`gsv_cpp` 的进程是 600 秒。
- 换当前模型时先停进程，原来在跑的再用新模型起（显卡装不下两个模型）。换模型后重新探测一次，状态先是启动中，再变为就绪或失败。没有当前模型时，这个角色的语音重建为只出文字（`breeze_model_absent`），有了当前模型再重建。跟随当前模型在声音重建用的同一把锁下进行。
- 慢机判断：`GET /capabilities` 的 `voice_slow` 在 `breeze_cpp` 下也有值，由 `breeze-server --list-devices` 读一次得出，与 gsv.cpp 用同一规则（`gsv_cpp_proc.slow_card`）：跑在 CPU 上，或它用的卡不是 NVIDIA 独显也不是 Apple 芯片，就算慢。首次启动据此在慢机上关掉语音。

### 模型库

模型是 `breeze_models.json` 列出的三个 GGUF（`q8_0` 默认、`q4_k`、`f16`），每个带字节数、sha256 和在本机的估计内存（macOS 是内存，Windows 是显存；`q8_0` 约 3.8 GiB / 4.7 GiB）。文件放在本机支持目录的 `voice-models/breeze/<id>/model.gguf`，同目录的 `models.json` 记着已装的模型和当前模型。

- 下载：只在路由 `POST /voice/models/download` 要求时开始；agentd 在下载途中停下的，下次启动且语音插件开着时接着下（`voice-models/breeze/downloading` 记着是哪个模型，取消即删），别的时候不会自动下载。下载和导入共用一个任务位置，同一时间只跑一个；另一个在跑时两者都答 `409 busy`。来源由设置 `voice_model_source` 选：`huggingface`、`hf_mirror`（hf-mirror.com），`auto`（默认）在 5 秒内 Hugging Face 答了 HEAD 就用它，否则用镜像。地址钉在目录里的提交上。先查磁盘空间；断点续传，`POST /voice/models/cancel` 停下时保留未完成的部分。下完后算一次 sha256，不符就删掉文件，失败原因 `sha_mismatch`；其余原因是 `disk_space`、`download`、`error:<异常类型>`。
- 导入：`POST /voice/models/import` 在后台复制一个非空 `.gguf` 文件，原文件不动，id 是 `imported-<8 位十六进制>`。它立刻答 `202 {"job": ...}`，任务状态是 `importing`，进度和下载一样从 `GET /voice/models` 读。能克隆就用 APFS 克隆，否则分块复制。复制前查磁盘空间（不够时失败原因是 `disk_space`）；`POST /voice/models/cancel` 停下时删掉复制了一半的文件。不校验 sha256，估计内存是文件大小加余量（macOS 0.5 GiB，Windows 1.3 GiB）。
- 选用和删除：第一个装好的模型自动成为当前模型；`POST /voice/models/activate` 换当前模型，`DELETE /voice/models/<id>` 删除：删当前模型时先让它不再是当前模型、等进程停下放开文件，再删目录，目录删完才从 `models.json` 去掉这一条；有文件删不掉（Windows 上文件正被打开）时这一条留着，答 `500 delete_incomplete`。换当前模型、装好第一个模型和删除依次进行，进程换用模型的顺序与 `models.json` 的写入顺序相同。换角色或换模型重建声音时，旧声音关闭：它正在说和排着的句子被切掉，进程不再启动。`DELETE /voice/base` 和 `DELETE /voice/base/old/<version>` 有文件删不掉时同样答 `500 delete_incomplete`。每次当前模型变化，agentd（`daemon/start_voice.py` 的 `follow_breeze_model`）让在跑的 Breeze 换用新模型，或在没有模型时重建为只出文字。
- `GET /voice/models` 回目录里的和导入的模型、下载进度和当前模型。

### GPT-SoVITS 底模

本机 gsv.cpp（`gsv_cpp`）跑在共用底模上，它的下载和校验见 [agentd](agentd.md)。设置「功能 › 语音合成」的「管理模型」不论选哪个引擎都列出两组：Breeze 模型，和 GPT-SoVITS 底模的当前版本与旧版本；「模型下载来源」两组共用。

- `GET /voice/base` 回 `{state, fraction, bytes_done, bytes_total, reason, version, variant, in_use, old}`：`version` 是清单版本，`variant` 是档位，`in_use` 在当前引擎是 `gsv_cpp` 时为真，`old` 是 `<支持目录>/voice-base/` 下其他版本目录的 `[{version, bytes}]`（app 换了新版清单后旧目录留着，`bytes` 是其中文件的大小之和）。
- `DELETE /voice/base` 删掉当前版本的目录；下载或导入在跑时答 `409 busy`。`gsv_cpp` 在跑时先让底模读作缺失，再像删当前 Breeze 模型那样重建声音，旧进程随之停下（Windows 删不了打开着的文件），然后才删文件；之后回复只出文字，直到重新下载或导入。
- `DELETE /voice/base/old/<version>` 删一个旧版本目录；不是单纯的目录名答 `400 invalid_payload`，是当前版本答 `409 current`，不存在答 `404 unknown_version`。
- 两条删除都回删除后的 `GET /voice/base`。替换是先删再导入或下载：导入本来就只复制缺的或大小不对的文件。

### 参考音

Breeze 按一段参考音（24 kHz 单声道 WAV 加它说的原话）克隆声音，每个进程运行期内每段只向 `breeze-server` 登记一次（`POST /v1/voices`，按路径、修改时间和原文记）。

- 包里的：角色包 `components.voice.model.languages.<语言>.references`，只读。可选 `default_for` 列出把这段当默认的 provider（见[角色包合同](../../protocol/character-library/README.md)）。
- 用户的：`<角色库>/user/<角色>/imports/voice-refs/<user-xxxxxxxx>/`，里面是 24 kHz 16 bit 单声道的 `audio.wav` 和 `ref.json`（原话、语言、时长）。`imports/` 在包更新后保留，导出角色包时不带。页面自己解码选中的文件（WAV、MP3、M4A、OGG、FLAC），把 24 kHz 单声道 16 bit 采样以 base64 发来。上传要求 2 到 30 秒、原话非空，失败原因 `too_short`、`too_long`、`no_text`。
- 当前参考音：只看这个声线语言下的参考音，包里的在前、用户的在后。默认是第一段 `default_for` 含 `breeze_cpp` 的包内参考音，没有就是第一段；角色的 Breeze 参数里有 `reference_id` 且这段还在时用它，否则用默认。删掉被选中的用户参考音会清掉这个选择。
- 一段也没有时，`unsupported:no_reference`，这个角色在 Breeze 下只出文字。角色是当前角色时，加上第一段或删去最后一段，她的语音随之重建。
- 路由：`GET /characters/<id>/voice/references?language=`、`POST` 同路径、`DELETE /characters/<id>/voice/references/<ref id>`；`language` 取 `zh` 或 `en`。

### 情绪、参数和种子

每个请求（一个分句，或一组分句，见下文“分句和行内声音”）一次 `POST /v1/audio/speech`，表单带 `text`、`instruction`、`cfg_scale`、`seed`、`voice_id`，可选 `temperature`、`top_k`。

- 分句没有情绪或是 `calm` 时是纯克隆：`instruction` 为空，`cfg_scale` 为 1。其他情绪取指令：文本语言以 `zh` 开头的用中文表，否则用英文表；先取角色自己改过的那一条（每条最多 200 字），没有则取内置的 `breeze_instructions.json`。`cfg_scale` 是角色的情绪强度，没设置时 1.5，范围 1 到 3、步长 0.1。
- `seed` 用角色设的，没设则每个请求随机取一个，免得 `breeze-server` 默认的固定种子让每句都说得一样。
- 角色的 Breeze 参数存在状态目录的 `voice-tuning.json` 的 `breeze` 下，路由是 `GET`/`PUT /characters/<id>/voice/breeze`：`reference_id`、`emotion_strength`、`temperature`（0.1 到 2）、`top_k`（1 到 100）、`seed`（0 到 2^31−1）、`instructions`；`GET` 同时回引擎的默认值。

### 分句和行内声音

分句由 `clauses.py` 的 `ClauseSplitter` 做，`ENGINE_INFO` 的 `breeze` 决定按哪种声音切：Breeze 的分句由 `spoken_breeze` 改写，其余由 `spoken_zh` 改写。

- `breeze` 策略下一个分句结束于：句末标点；情绪标记变化的位置（变化前的话单独成句，不受最短长度限制，落在行内声音中间时提前到它之前）；长过 60 个字符时在 60 之前的最后一个停顿（`，、；：,;:`，数字之间的 `,` `:` 不算），没有就在 60 之后的第一个停顿，停顿后紧跟的右引号和右括号留在这一句。句末标点后的引号（含直引号 `"` `'`）同样算在句末。句末标点处和那个停顿处，字数不到下限（中文 5、日文 4、英文 12，不含标点和空格）的短句并入下一句；回复结束时剩下的只有标点和空格，就不再单独成句。
- `spoken_breeze` 不把英文词改成中文，也不拼读字母，大写词和单个字母照原样；只有带数字的词把数字和分隔符读出来。其余改写与 `spoken_zh` 相同：时间（时 ≤ 24、分 ≤ 59；`1:02:03` 读作 `1小时02分03秒`，`50:50` 不当时间）、小数、两个点以上的纯数字（`127.0.0.1` 读作 `127点0点0点1`）、货币（`$1,299` 读作 `1299美元`）、单位（两位或四位的整十数后跟 `s` 是年代，`90s` 读作 `90年代`，别的数后跟 `s` 是秒）和文件名。两空格或两个字母数字之间单独的 `*` 读作「乘」，字母后的 `#`（C#）读作 sharp（`spoken_zh` 读「升」），其余 `*`、`#`、反引号去掉；纸牌花色读作黑桃、红桃、梅花、方块，`★` `☆` 读作「星」，连着 N 个读作「N星」，其余表情和符号去掉。改写后还有字母、数字或汉字就用改写的结果。
- Breeze 的一行回复，第一句单独、立刻请求；之后的分句在队列里等，直到前面还没播完的音频按时钟估计少于 3 秒、回复已结束，或者再等也并不进同一组（情绪或文字语言不同、带预备音频、估计时长到 20 秒），再把队首情绪和文字语言相同的连续分句合成一次请求，让模型在句间保留语调和停顿。每个分句仍是自己的 C2 流：每句的结束位置按 `_estimated_samples` 乘以这次会话学到的语速来估计，从估计值的 0.85 倍起找第一段至少 120 ms 的静音，切在其中第 60 ms 处；到 1.6 倍还没有，就切在这段里最安静的 10 ms。组里后面的分句在自己的音频开始时才离开队列，打断照原来的规则处理。一组的最后一句之后补一段静音：逗号类 0.15 秒、句末 0.4 秒、省略号 0.5 秒、其他 0.25 秒；这一行已经结束且队列为空时不补。
- 行内声音是白名单 `brain/markers.py` 的 `SOUNDS`：`[笑]`、`[叹气]`、`[咳嗽]`、`[清嗓子]`、`(laugh)`、`(sigh)`、`(cough)`、`(clears throat)`，别的方括号和圆括号内容都当普通文字；白名单里的标签后面紧跟 `(...)` 时不当 Markdown 链接。行内代码里的标签不算声音：用户照原样看到，合成时读出标签里的字、不带括号。只有 provider 是 `breeze_cpp` 或 `breeze_api` 且设置 `voice_inline_sounds`（默认开，每句读取）开着时，它们留在送去合成的分句里，persona 提示里也多一句（简体中文和英文回复语言各有一句，日语没有）告诉模型可以偶尔写；否则从分句里去掉。除代码里的以外，用户看到的文字里没有它们。

### 语言

Breeze 只说 `zh` 和 `en`。声线语言是别的（如 `ja`）时，`unsupported:language_unsupported`，这个角色只出文字；用户可在「功能 › 语音」换 GPT-SoVITS。

### 与本机动作生成的显存交接

Windows 上，同时满足以下条件时 `daemon/start_motion.py` 建一个 `VramHandoff`：`motion_generation` 插件开着，`--motion-url` 在回环地址且没有 `--motion-ssh-host`，provider 是 `breeze_cpp`，且有 `--breeze-server`。动作生成每次 `generate` 前先 `hold`：语音插件关着时（每轮第一个 hold 时读，插件可在运行中打开）不读设备也不卸载；`breeze-server --list-devices` 读一次，它用的卡（第一块独显，没有就第一块集显）总显存不超过 8.5 GiB 时卸载 Breeze 模型：正在合成的那句先合成完（最多等 5 秒），再停进程（原因 `unloaded`），之后来的句子等到装回，或等到过期，以 `engine_not_ready` 失败；静音时也卸载，期间取消静音或新建的 Breeze 声音都不启动。读设备失败时按小卡处理，下次 `hold` 再读。`generate` 结束或超时后装回，多个 `hold` 重叠时最后一个放开才装回；装回时恢复卸载前的样子：原来在跑、期间要过预热或有句子在等时启动并重新计时空闲停止，原来已停或期间被静音、隐藏、空闲到期时不启动。macOS 不交接。`/diag/state` 的 `connections.tts.unloaded` 告诉是否卸着。

### 请求冲突

`breeze-server` 一次只做一个请求：句子被中途打断后，它可能还在做上一句，这时新请求得到 409。agentd 每 0.1 秒重发一次，最多 1.5 秒，仍是 409 才以 `http_409` 失败；其他非 200 状态直接以 `http_<状态>` 失败，响应体的前 200 个字符记进日志。流没有以结束块收尾（`breeze-server` 合成失败时直接断开）算 `bad_stream`；120 秒收不到一个字节算 `unreachable`，并把进程标为无响应，直到 `/health` 再答 `loaded`。

## 测试

单测只需要 numpy，不需要 torch 或 kalpy：

```sh
cd voice/tts-service && ../../agent/.venv/bin/python -I -m unittest discover -s . -p 'test_*.py'
```
