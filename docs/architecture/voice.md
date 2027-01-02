# 语音合成服务

[English](voice.en.md) · [文档索引](../README.md)

## 概述

声音来自设置 `voice_provider` 选的引擎（`agent/agentd/voice/providers/`）：`breeze_cpp`（默认，见[本机 Breeze 引擎](#本机-breeze-引擎)）、`gsv_cpp`（本机 gsv.cpp，见 [agentd](agentd.md#语音)）、`breeze_api`、`gsv_api`（标准 GPT-SoVITS 接口）和 `openai_speech`（OpenAI 兼容接口）。引擎只给 PCM，agentd 把它写成 C2 语音流（`protocol/C2-speech-stream`）交给渲染器，口型由渲染器从声音里算。

## MLX 版 gsv 服务

`voice/mlx/gsv_mlx_server.py` 在 Apple Silicon 上用 MLX 跑 gsv.cpp 的模型，HTTP 接口与 gsv.cpp 的 `gsv_server` 相同（`GET /health`、`GET /set_gpt_weights`、`POST /tts`）。依赖按 `voice/mlx/requirements.lock`（Python 3.12）装：

```sh
cd voice/mlx && python -I gsv_mlx_server.py --models <gsv 底模目录> [--port 9880] [--sidecar 127.0.0.1:9882] [--token <令牌>] [--allow-path <目录>]
```

`--models` 是 gsv 底模目录：里面是底模 GGUF（`gsv-bert-f16.gguf` 等），旁边 `voices/<名字>/manifest.json` 是各声线。`--sidecar` 指向已在运行的 gsv.cpp 文本 sidecar（`tools/text_sidecar.py`），本服务不启动它。启动 sidecar 时要设 `GSV_G2PW_MODEL=<底模目录>/frontend/g2pw`、`GSV_BERT_DIR=<底模目录>/frontend/bert_tokenizer`、`NLTK_DATA=<底模目录>/nltk_data`、`GSV_FAST_LANGDETECT=<底模目录>/frontend/fast_langdetect`、`OPEN_JTALK_DICT_DIR=<底模目录>/frontend/open_jtalk_dic_utf_8-1.11`，缺了它处理不了文本，合成会等到超时。`--token` 非空时除 `/health` 外都要带 `Authorization: Bearer <令牌>`，`--host` 不是本机地址时必须给令牌。`ref_audio_path` 必须在 `--allow-path` 给的某个目录下，没给时必须在启动目录或 `<系统临时目录>/gsv_refs` 下。只提供 manifest 里 `version` 为 `v5turbo` 的声线，读不出的 manifest 跳过并记进日志。引擎跑不了的参数（例如 `max_steps` 超过 3000、`top_k` 超过 1025）答 400。客户端 60 秒不收声音就断开它。agentd 以语音来源 `gsv_api` 连它：config.json 里 `voice_provider` 为 `gsv_api`，`services.tts_api` 的地址为 `http://127.0.0.1:9880`。

## 本机 Breeze 引擎

agentd 在本机起 `breeze-server` 合成。它是 Breeze-TTS-2.cpp 打上 `voice/breeze/patches/` 里的补丁后编出的程序，由组件 `voice.breeze` 带（见[组件与安装](../components.md)），不带模型。代码在 `agent/agentd/voice/`：`providers/breeze_cpp_proc.py`（进程）、`providers/breeze_cpp.py`（合成）、`breeze_models.py`（模型库）、`references.py`（参考音）、`tuning.py`（角色参数）、`clauses.py`、`spoken.py`（分句和送去合成的文本）。

Breeze 也可以跑在用户自己运行的 Breeze 服务上（官方 Breeze-TTS-2.cpp 的 `breeze-server` 发行版，或别的产品自带的那一个）：`voice_provider` 为 `breeze_api` 时连服务记录 `tts_breeze`（默认关，`http://127.0.0.1:8090`），带它自己保存的令牌；地址里的路径加在每个路由前。请求与内置引擎相同，参考音、角色的 Breeze 参数和 `default_for` 的 `breeze_cpp` 也共用，但不起进程、不载入也不卸载模型。服务的 `GET /health` 答 200 即算就绪，除非响应体写着 `"loaded": false`。服务重启后会忘掉它给过的声音 id：`/v1/audio/speech` 答 404 时重新登记参考音，再请求一次。服务没开时原因是 `not_configured:breeze_api`。

### 进程

- 所有角色共用一个 `breeze-server`：在两个都用 Breeze 的角色之间切换时，provider 和它的进程都保留。没有 `--breeze-server` 时原因是 `not_configured:breeze_cpp`，有引擎但没有当前模型时是 `breeze_model_absent`（只有这个原因会让外壳提示去「功能 › 语音」下载或导入模型），角色没有可用参考音时是 `unsupported:no_reference`；这三种情况都不起进程，这个角色只出文字。
- 每次启动选一个空闲的回环端口和一个新的随机令牌，所有路由（含 `/health`）都要带 `Authorization: Bearer <令牌>`。进程带 agentd 的 `--parent-pid`，agentd 退出时它跟着退出。`--parallel 1` 让它一次只做一个请求，`--split-chars 0` 让它把一个分句整句合成，不再自己切。输出追加到状态目录的 `breeze_cpp/logs/server.out`，超过 1 MiB 时下次启动清空。
- Windows 上文本编码器可以放在 CPU 上（`--te-cpu`）：它约占模型的四分之一，只在每个请求出声之前读一遍文字，所以代价是开口晚一点，出声后的速度不变。设置 `voice_save_memory` 为 `auto`（默认）时，独立显卡的总显存不超过 8.5 GiB 就这样放，同时用 `GGML_VK_DISABLE_COOPMAT2=1` 关掉 NVIDIA 的 coopmat2 扩展：驱动为它另占几 GiB 显存，关掉后引擎改用通用的 `KHR_cooperative_matrix`，生成稍慢；`on`、`off` 固定。改了以后，她下次要说话时换一个进程；那时还有一句没说完，就再等下一次。不放到 CPU 时，也把它的词表留在内存（`BREEZE_TE_EMBED_CPU=1`），约 0.3 GiB，不影响速度和声音。macOS 的显存就是内存，两样都不做。
- `breeze-server` 自己载入模型，`/health` 回 `loaded: true` 才算就绪，最多等 300 秒。进程退出后按 1 秒起、每次翻倍、最长 30 秒的间隔重启；连续崩 5 次（就绪满 60 秒后的崩溃不算连续；卡死的那次还要出过声音才不算）、300 秒内没就绪或程序起不来时停在失败，直到她下次要说话。失败原因是 `crash_loop`、`server_not_ready` 或 `server_unavailable`，合成时以 `engine_failed:<原因>` 报出。
- 只有一条规则：她要说话时起进程（一轮开始、按键说话打断、协作开始时先起，不等第一句），闲够设置 `voice_unload_after` 选的时间就停，默认 5 分钟，可选 1 分钟到不释放；改了立即生效。`gsv_cpp` 相同。启动、下载完模型、换角色、取消静音和显示她都不起进程，只有一个例外：引擎文件在本机还没出过声时（新装或更新后），语音建立时若她能出声，会先静默合成一句，进程随之启动。静音和隐藏也不另外停它。
- 换当前模型时先停进程，原来在跑的再用新模型起（显卡装不下两个模型）。换模型后重新探测一次，状态先是启动中，再变为就绪或失败。没有当前模型时，这个角色的语音重建为只出文字（`breeze_model_absent`），有了当前模型再重建。跟随当前模型在声音重建用的同一把锁下进行。
- 慢机判断：`GET /capabilities` 的 `voice_slow` 在 `breeze_cpp` 下也有值，由 `breeze-server --list-devices` 读一次得出，与 gsv.cpp 用同一规则（`gsv_cpp_proc.slow_card`）：跑在 CPU 上，或它用的卡不是 NVIDIA 独显也不是 Apple 芯片，就算慢。首次启动据此在慢机上写 `mute: true`，「语音」照样打开；解除静音时设置页先提醒。

### 模型库

模型是 `breeze_models.json` 列出的三个 GGUF（`q8_0` 默认、`q4_k`、`f16`），每个带字节数、sha256 和在本机的估计内存（macOS 是内存，Windows 是显存；`q8_0` 约 3.8 GiB / 4.7 GiB）。文件放在本机支持目录的 `voice-models/breeze/<id>/model.gguf`，同目录的 `models.json` 记着已装的模型和当前模型。

- 下载：只在路由 `POST /voice/models/download` 要求时开始；agentd 在下载途中停下的，下次启动且语音插件开着时接着下（`voice-models/breeze/downloading` 记着是哪个模型，取消即删），别的时候不会自动下载。下载和导入共用一个任务位置，同一时间只跑一个；另一个在跑时两者都答 `409 busy`。来源由设置 `voice_model_source` 选：`huggingface`、`hf_mirror`（hf-mirror.com），`auto`（默认）在 5 秒内 Hugging Face 答了 HEAD 就用它，没答或答的是 429、5xx 就用镜像。地址钉在目录里的提交上。先查磁盘空间；断点续传，服务器不理会 `Range`、从头发整个文件时也留着已有的部分；`POST /voice/models/cancel` 停下时保留未完成的部分，超过 7 天没有继续的未完成下载会在启动时自动清理，也可以在界面上直接点「清理」删掉。下完后算一次 sha256，不符就删掉文件，失败原因 `sha256`；其余原因是 `disk_space`、`download`、`io`、`error:<异常类型>`。目录里的提交或 sha256 变了时，已装的同 id 模型会标 `update_available`，更新时先下载到 `.update/`，校验通过后停下占用进程并原子替换旧文件，再恢复当前模型。底模、识别模型和组件用同一个下载器（`voice/transfer.py`）和同一套原因，解压失败是 `unpack`。
- 导入：`POST /voice/models/import` 在后台复制一个 GGUF 格式的 `.gguf` 文件（按文件头判断），原文件不动，id 是 `imported-<8 位十六进制>`。它立刻答 `202 {"job": ...}`，任务状态是 `importing`，进度和下载一样从 `GET /voice/models` 读。能克隆就用 APFS 克隆，否则分块复制。复制前查磁盘空间（不够时失败原因是 `disk_space`）；`POST /voice/models/cancel` 停下时删掉复制了一半的文件。不校验 sha256，估计内存是文件大小加余量（macOS 0.5 GiB，Windows 1.3 GiB）。
- 选用和删除：第一个装好的模型自动成为当前模型；`POST /voice/models/activate` 换当前模型，`DELETE /voice/models/<id>` 删除（也能清理未装完的目录模型残留；正在下载该模型时答 `409 busy`）：删当前模型时先让它不再是当前模型、等进程停下放开文件，再删目录，目录删完才从 `models.json` 去掉这一条；有文件删不掉（Windows 上文件正被打开）时这一条留着，答 `500 delete_incomplete`。换当前模型、装好第一个模型和删除依次进行，进程换用模型的顺序与 `models.json` 的写入顺序相同。换角色或换模型重建声音时，旧声音关闭：它正在说和排着的句子被切掉，进程不再启动。`DELETE /voice/base` 有文件删不掉时同样答 `500 delete_incomplete`。每次当前模型变化，agentd（`daemon/start_voice.py` 的 `follow_breeze_model`）让在跑的 Breeze 换用新模型，或在没有模型时重建为只出文字。
- `GET /voice/models` 回目录里的和导入的模型（含 `update_available` 与 `partial_bytes`）、下载进度和当前模型。语音功能关闭时仍可通过 `GET`/`DELETE` 查看和删除本地已有的语音模型，但不能下载、更新或切换。

### GPT-SoVITS 底模

本机 gsv.cpp（`gsv_cpp`）跑在共用底模上，它的下载和校验见 [agentd](agentd.md)。「功能 › 语音」的「语音模型」不论选哪个引擎都列出 Breeze 模型和 GPT-SoVITS 底模的当前版本；在需要 SenseVoice 的系统上（Windows 和 macOS 26 之前）或磁盘上仍有旧 SenseVoice 文件时，也列出语音识别模型。「模型下载来源」共用。

- `GET /voice/base` 回 `{state, fraction, bytes_done, bytes_total, reason, version, in_use, disk_bytes}`：`bytes_total` 在 `absent` 时只算缺的文件，其余时候是底模的总大小，`version` 是清单版本，`in_use` 在当前引擎是 `gsv_cpp` 时为真，`disk_bytes` 是当前目录和残留旧版本目录占用的实际字节数。
- `DELETE /voice/base` 删掉当前版本的目录及旧版本的残留目录（未就绪但磁盘有残留时也可调用清理）；下载或导入在跑时答 `409 busy`。`gsv_cpp` 在跑时先让底模读作缺失，再像删当前 Breeze 模型那样重建声音，旧进程随之停下（Windows 删不了打开着的文件），然后才删文件；之后回复只出文字，直到重新下载或导入。
- app 换了新版清单后，新版的文件都核对过时 agentd 删掉 `<支持目录>/voice-base/` 下旧版本的目录（只删有校验记录的）。未完成且超过 7 天的 `.partial` 会在空闲启动时自动清理。
- 语音识别模型 SenseVoice 同样启用旧版本清理（只清 `sensevoice-` 前缀且带记录的兄弟目录）和超过 7 天的 `.partial` 清理。`GET`/`DELETE /recognizer/model` 和 `POST /recognizer/model/download`、`cancel` 供设置页管理下载、查看占用和删除（下载中删答 `409 busy`）。
- 底模已就绪时，`POST /voice/base/import` 先在临时目录准备同一版本的全部文件并解压。准备期间仍可用原底模，取消后回到 `ready`。文件齐全后才停止使用底模的进程，逐个原子替换对应文件，保留目录里的其他文件。替换失败时，若底模仍可用，`GET /voice/base` 返回 `ready` 和失败原因 `reason`。

### 参考音

Breeze 按一段参考音（24 kHz 单声道 WAV 加它说的原话）克隆声音，每个进程运行期内每段只向 `breeze-server` 登记一次（`POST /v1/voices`，按路径、修改时间和原文记）。每次有话要说时，引擎一就绪就先登记「平时」那段，不等分句用到；各情绪的等这句话说完、没有别的话要说时再登记。有分句在合成或在等引擎时不开始登记。

- 包里的：角色包 `components.voice.model.languages.<语言>.references`，只读。可选 `default_for` 列出把这段当默认的 provider（见[角色包合同](../../protocol/character-library/README.md)）。
- 用户的：`<角色库>/user/<角色>/imports/voice-refs/<user-xxxxxxxx>/`，里面是 24 kHz 16 bit 单声道的 `audio.wav` 和 `ref.json`（原话、语言、时长）。`imports/` 在包更新后保留，导出角色包时不带。页面自己解码选中的文件（WAV、MP3、M4A、OGG、FLAC），把 24 kHz 单声道 16 bit 采样以 base64 发来。上传要求 2 到 30 秒、原话非空，失败原因 `too_short`、`too_long`、`no_text`。
- 当前参考音：只看这个声线语言下的参考音，包里的在前、用户的在后。默认是第一段 `default_for` 含 `breeze_cpp` 的包内参考音，没有就是第一段；角色的 Breeze 参数里有 `reference_id` 且这段还在时用它，否则用默认。没有选择时，没有分给情绪的第一段用户参考音先于默认。带情绪的一句用 `emotion_references` 给这个情绪的那段（`null` 表示就用当前这段）；没给时，当前这段来自包就用包里第一段 `emotions` 含这个情绪的，来自用户就仍用当前这段。每段参考音登记前都把人声调到同一响度（−16.9 dB，约 −18 LUFS；会削波时少调一些），包里的、用户的、带情绪的都一样，因为模型按参考音的响度说话：这样换角色、换情绪、换参考音时音量接近。用户给角色设的响度补偿在这之后照旧起作用。删掉用户参考音会清掉指向它的选择。
- 说话音量：参考音一样响，模型每句的音量仍会差几分贝，所以 `providers/breeze_cpp.py` 的 `Even` 边收边把话往 −18 dB（参考音统一后平静句的平均响度）拉。每个请求（一个分句或一组分句）从不增不减开始，听满约 0.5 秒人声后，主要按最近 1 秒人声的响度，每秒最多变 2 dB，总共最多加减 3 dB；安静处不算人声。增益只由前面的音频决定，不多等一段才出声；快到满幅的采样会压弯，不削波。每个请求的头 10 ms 从无声升起，因为模型有时从半个音开始，直接放会“啪”一声。`breeze_cpp` 和 `breeze_api` 都经过它，正常说话、提前合成和试听也一样；有意说轻、说响的话会被拉平一些。角色自己的录音和别的引擎不经过它：别的引擎输出多响各不相同，没有共同的目标。它在切分句和写 C2 流之前，所以口型按拉过之后的声音算；用户的响度补偿和语音音量在 `speech.begin` 的 `gain` 里，只作用于扬声器，不改口型，也不会被拉回去。
- 一段也没有时，`unsupported:no_reference`，这个角色在 Breeze 下只出文字。角色是当前角色时，加上第一段或删去最后一段，她的语音随之重建。
- 路由：`GET /characters/<id>/voice/references?language=`、`POST` 同路径、`DELETE /characters/<id>/voice/references/<ref id>`；`language` 取 `zh` 或 `en`。

### 情绪、参数和种子

每个请求（一个分句，或一组分句，见下文“分句和行内声音”）一次 `POST /v1/audio/speech`，表单带 `text`、`instruction`、`cfg_scale`、`seed`、`voice_id`，可选 `temperature`、`top_k`。`text` 末尾总带一个换行：没有它时，模型常在最后一个音还没收住时就停。模型把一些中文词存成一个整词元，其中一部分会整个念错（如「环境变量」「配置文件」），中间有空格就念得对：`breeze_breaks.json` 列出这些词和空格的位置，`voice/spoken.py` 的 `broken` 只在这个表单的 `text` 里加空格，并把一些英文词换成它念得对的写法（`RESPELLED`，如 `JSON` 写成 `J S O N`、`C#` 写成 `C sharp`）；没有汉字的文字（如英文回复）两样都不改。分句的字幕、记录、切分和 C2 流用的都是没这样改过的文字，别的引擎也不改。

- 分句没有情绪或是 `calm` 时是纯克隆：`instruction` 为空，`cfg_scale` 为 1。其他情绪取指令：文本语言以 `zh` 开头的用中文表，否则用英文表，都在 `breeze_instructions.json`。`cfg_scale` 是角色的情绪强度，没设置时 1.5，范围 1 到 3、步长 0.1；带行内声音、其余字数不超过 12（不含标点和空格）的短分句最多用 1。
- `seed` 用角色设的，没设则每个请求随机取一个，免得 `breeze-server` 默认的固定种子让每句都说得一样。
- 角色的 Breeze 参数存在状态目录的 `voice-tuning.json` 的 `breeze` 下，路由是 `GET`/`PUT /characters/<id>/voice/breeze`：`reference_id`、`emotion_references`（情绪到参考音 id，只记用户改过的）、`emotion_strength`、`temperature`（0.1 到 2）、`top_k`（1 到 100）、`seed`（0 到 2^31−1）；`GET` 同时回引擎的默认值。

### 分句和行内声音

分句由 `clauses.py` 的 `ClauseSplitter` 做，`ENGINE_INFO` 的 `breeze` 决定按哪种声音切。文本语言以 `zh` 开头的分句在合成前再过一道：`reads_english` 的引擎（Breeze 和 `openai_speech`）用 `spoken_breeze`，把记号改写成字；其余（GPT-SoVITS）用 `spoken_zh` 改写。英文分句只在 `reads_english` 的引擎上过 `spoken_english`，其他语言照原文送去。

`ClauseSplitter` 先去掉只给看、不念的 Markdown：代码块、表格行、网址和公式（`$…$`、`$$…$$`、`\(…\)`、`\[…\]`），行内代码照念。哪些写法算公式和界面一致，见[网页 UI](web-ui.md)的 `features/markdown/`。流式收到一半的公式先留着，写完再跳过；段落或回复结束还没收尾，就当普通文字念。分句的位置按显示的原文算，跳过的部分也算在内。

- `breeze` 策略下一个分句结束于：句末标点；回复的第一个分句还可以在第一个停顿或破折号（后面紧跟数字的不算，`9点—12点`）处结束，只要够长（含汉字或假名时至少 8 个字，否则至少 18 个字符，只数字母、数字、汉字、假名和要念的 `★` 与花色），这一句后面又至少来了一个分句下限的字数，以便尽早出声（剩下的只有一两个词时单独送去合成会多出杂音，就不切）；情绪标记变化的位置（变化前的话单独成句，不受最短长度限制，落在行内声音中间时提前到它之前）；长过 60 个字符时在 60 之前的最后一个停顿（`，、；：,;:`，数字之间的 `,` `:` 和数字后面的 `、` 不算），没有就在 60 之后的第一个停顿，停顿后紧跟的右引号和右括号留在这一句。句末标点后的引号（含直引号 `"` `'`）同样算在句末。句末标点处和那个停顿处，字数不到下限（中文 5、日文 4、英文 12，数法同上）的短句并入下一句；回复结束时剩下的只有标点、空格、表情或一个颜文字，就不再单独成句。
- `spoken_breeze` 去掉 Markdown 标记（行首的标题 `#` 和列表 `*`、表示强调的 `*`、反引号）、表情符号和颜文字（`(^_^)`、`T_T`），再按 `RULES` 从上到下把 Breeze 照原文会念错的记号写成字；屏幕上的字和记录不变。普通数字、`2026 年 1 月 5 日`、`85%`、`16GB`、版本号和文件名它本来就念得对，照原文送去；规则拿不准的写法也照原文。括号里是按键上的一个符号，或 `->` 这样的一串符号（`(+)`、`(✓)`、`(->)`），不算颜文字，留着。

  | 写的 | 送去合成的 |
  |---|---|
  | `1,350,000`、`3.14`、`-12`、`100%` | `一百三十五万`、`3点一四`、`负12`、`百分之百` |
  | `2026-12-31`、`3:30`、`1:02:03`、`25:00` | `2026年12月31日`、`3点半`、`1小时2分3秒`、`25分钟`（先看紧挨着的词：`还剩 3:30` 是 `3分30秒`，`16:10 的屏幕` 是 `16比10`，`晚上 11:45:30` 是 `11点45分30秒`；`v2026.12.31` 是版本号，照原样） |
  | `3-5 天`、`90%-95%`、`周一~周五`、`22:00-7:00` | `3到5 天`、`90%到95%`、`周一到周五`、`22点到7点`（两个数之间是连字号时，后面的数更大才算范围，`2-1` 照原样；两个时刻不比大小；在带 `+` 或 `=` 的算式里，如 `3-5+2=0`，念「减」；`=` 后面只有两个数时，如 `$1 = 7-8 元`，仍是范围） |
  | `30分钟-1小时`、`3楼-5楼` | `30分钟到1小时`、`3楼到5楼`（两个数的单位相同或同类才算范围，`3栋-502` 照原样） |
  | `¥1,299`、`$10-20`、`$1.5M`、`5km`、`-5℃`、`20MB/s` | `1299元`、`10到20美元`、`150万美元`、`5公里`、`零下5度`、`20MB每秒`（范围的两头各用自己的货币和单位：`$10-€20` 是 `10美元到20欧元`） |
  | `体力-1`、`降到-5`、`跌了-2.5%` | `体力负1`、`降到负5`、`跌了负2.5%`（紧跟在汉字后的连字号，只有前面是「到、力、量」这类字，或后面是温度、百分比、金额时才念「负」，其余照原样：`歼-20`） |
  | `1/3`、`16:9`、`2 * 3`、`x > 5`、`设置 → 语音` | `3分之1`（旁边有表示日期的词时，如 `4/10 截止`，是 `4月10日`）、`16比9`、`2乘3`、`x大于5`、`设置，语音` |
  | `400-820-8820` | `4008208820` |
  | `7-11 便利店` | `Seven Eleven 便利店` |
  | `#12`、`①`、行首的 `【提醒】`、`★★★☆` | `12号`、`1、`、`提醒，`、`3星` |
  | `getUserInfo()`、`src/main`、`v0.1.0-beta` | `get user info`、`src main`、`v0.1.0 beta` |

  `iOS / Android` 和 `File > Open` 这种词之间的符号不改。紧挨着点数的纸牌花色读作黑桃、红桃、梅花、方块，单独的花色当表情，不读；`★` `☆` 读作「星」，连着的读作「N星」，N 是实心的个数。
- `spoken_english` 给会念英文的引擎用在英文回复上：同样去掉 Markdown 标记、表情符号和颜文字，再按 `EN_RULES` 把它念错的记号写成词。`85%`、`1/3`、`16:9`、`#128`、`1,024`、`Ctrl+C` 照原文送去，写成词并不念得更准。数字加 `s` 也照原文，有表示时间的词说的就是它时才念成秒：`wait 60s`、`30s left`、`the delay is 30s` 是秒，`her 20s`、`the low 20s`、`iPhone 6s`、`a pair of 8s` 照原文。单独的花色符号当表情去掉。

  | 写的 | 送去合成的 |
  |---|---|
  | `200ms`、`-5°C`、`60km/h` | `200 milliseconds`、`minus 5 degrees`、`60 kilometers per hour` |
  | `v2.3.1` | `version 2 point 3 point 1` |
  | `$12.50`、`$1–$2.50`、`$1.5M`、`$10/month` | `12 dollars and 50 cents`、`1 dollar to 2 dollars and 50 cents`、`1.5 million dollars`、`10 dollars per month` |
  | `3-5 days`、`9:00-18:00` | `3 to 5 days`、`9:00 to 18:00` |
  | `07:05`、`1:02:03`、`2026-12-31` | `7:05`、`1 hour 2 minutes 3 seconds`（一天里的时刻，如 `11:45:30 PM`，照原样）、`December 31, 2026` |
  | `x >= 10`、`Settings → Voice` | `x is at least 10`、`Settings, Voice` |
  | `getUserInfo()`、`src/main` | `get user info`、`src main` |
  | `♠A` | `A of spades` |

- `spoken_zh` 把英文词改成中文或拼读字母，并改写时间（时 ≤ 24、分 ≤ 59；`1:02:03` 读作 `1小时02分03秒`，`50:50` 不当时间）、小数、两个点以上的纯数字（`127.0.0.1` 读作 `127点0点0点1`）、货币（`$1,299` 读作 `1299美元`）、单位和文件名。四位或带撇号的整十数，以及 50 到 90 的整十数，后跟 `s` 是年代（`90s` 读作 `90年代`），紧挨着「等」「倒计时」「超时」「延迟」、wait、timer、timeout 这类词时是秒（`60s 的倒计时` 也是）；别的数后跟 `s` 都是秒。两空格或两个字母数字之间单独的 `*` 读作「乘」，字母后的 `#`（C#）读作「升」，其余 `*`、`#`、反引号去掉；花色、星和表情与 `spoken_breeze` 相同。
- 这几种处理后不剩字母、数字或汉字时，都用原文。
- Breeze 的一行回复，第一个分句单独、立刻请求；之后的分句在队列里等，直到前面还没播完的音频按时钟估计少于 3 秒、回复已结束，或者再等也并不进同一组（情绪或文字语言不同、带预备音频、估计时长到 20 秒），再把队首情绪和文字语言相同的连续分句合成一次请求，让模型在句间保留语调和停顿。每个分句仍是自己的 C2 流：`pacing.Cuts` 只数有声的时长，在所有停顿里选一组让每句的有声时长都最接近它的字数，句子里的标点还没听到停顿时，这一句不太会就此结束；切在停顿开头 60 ms 内。整次请求的音频到齐才定，在此之前只送出肯定属于当前这句的音频；引擎的下一块要是比上一块慢一倍、还没播的音频就撑不到它来时，按已听到的部分提前定，只送出撑到那时要用的量，所以引擎慢时会切得差一些，但不会因为等着切而断声。音频不够分时，后面的句子得到 10 ms 静音。组里后面的分句在自己的音频开始时才离开队列，打断照原来的规则处理。一组的最后一句之后补一段静音：逗号类 0.15 秒、句末 0.4 秒、省略号 0.5 秒、其他 0.25 秒；这一行已经结束且队列为空时不补。
- 一次请求说完后，agentd 比较它的有声时长和按字数、照这个声音平时语速估出的时长。长或短到 1.4 倍以上时，可能漏了一句或停不下来，它在 `trace_events` 里记一行 `speech.off_pace`：`ratio` 是两者的比，`clauses` 是这次请求有几个分句。只记，不重念：声音已经边收边放（`voice_phrasing` 为 `whole` 时例外，见下）。一两个字念错不改变时长，这里看不出来；一组越长，漏掉其中一句越不容易看出来；只有一个分句时，念对的也偶尔会到这个比例。这个声音的第一次请求没有平时语速可比，不记。
- 设置 `voice_phrasing`（只对 Breeze）：`quick` 让第一个分句可以在停顿处结束；`sentence` 让它到句末才结束；`whole` 等整段回复写完，再把所有请求的音频都合成好才开始送，所以模型中途用工具、引擎比说话慢时都不会停。一次请求失败，或有声时长偏离平时语速到 1.4 倍以上时，`whole` 会在开口前重新合成一次，两次都偏时用较接近的一次；两次都失败就不再请求，轮到它时这几个分句报 `speech.failed`，其余的照常念。做好的音频按请求一份份送，前面还没播完的少于 3 秒才送下一份：一次全送会超出 `/speech` 保留的 512 行，渲染器来不及读就丢句。实时会话里松开按键时已备好的应答（「嗯，我在。」）不等整段，马上播，之后的回答再整段做好。`auto`（默认）与 `quick` 相同，但最近 6 次请求里只要有一次让播放等引擎超过 0.3 秒（请求中间，或接不上前一次请求；第一次请求开口前的等待不算），下一段回复就按 `whole` 来；连着 6 次都跟得上后换回。这个记录只在内存里，agentd 启动后的第一段回复总是先按 `quick`。
- 一段静音最长 0.8 秒，模型停得更久的部分由 `pacing.Cuts` 去掉。低于 −40 dB 算静音；整个请求都很轻时，改为比其中最响处低 20 dB 才算，最低到 −60 dB，所以很轻的话不会被当成静音去掉。
- 行内声音是白名单 `brain/markers.py` 的 `SOUNDS`：`[笑]`、`[叹气]`、`[咳嗽]`、`[清嗓子]`、`(laugh)`、`(sigh)`、`(cough)`、`(clears throat)`，别的方括号和圆括号内容都当普通文字；白名单里的标签后面紧跟 `(...)` 时不当 Markdown 链接。行内代码里的标签不算声音：用户照原样看到，合成时读出标签里的字、不带括号。只有 provider 是 `breeze_cpp` 或 `breeze_api` 且设置 `voice_inline_sounds`（默认开，每句读取）开着时，它们留在送去合成的分句里，persona 提示里也多一句（简体中文和英文回复语言各有一句，日语没有）告诉模型可以偶尔写；否则从分句里去掉。除代码里的以外，用户看到的文字里没有它们。

### 她自己的录音

角色包的声线组件可以带角色自己的录音（`sounds`，格式见[角色包合同](../../protocol/character-library/README.md)）：笑、叹气、应一声、谢谢这样的短声。`voice/own_sounds.py` 用自己的一个 `SpeechRelay` 把它们写进同一条 `/speech` 流，口型、音量和响度补偿与合成的话一样；它不需要语音引擎，也不需要模型，只要「语音」功能开着。`daemon/recorded.py` 决定什么时候放：

- 短声：摸头、捏脸、拖起她、朝她喷水时，用她的性格给这个触碰的情绪选；动作开始时，按 `clips` 里这个动作的种类选，有词的种类（`WORDS`，如点头的应声）不放，因为这时没有人跟她说话（用户在打字时都不放）；坐下休息时叹口气；离开满 10 分钟回来、当天第一句问候之前，叫一声用户；没有接模型时收到礼物，说一声谢谢；用户发来战术表情时，放它指定的短声里的一个，包里没有或刚放过时换同一类的另一个，再没有就只动脸和身体。
- 录音清单里的整句（`lines`）不放：那是游戏里特定情景的台词，在桌面上多半答非所问。
- 不放：设置 `voice_own_sounds` 关着、静音、隐藏、免打扰、开会、全屏、跳舞、协作中，用户正在说话，她正在说或就要说。战术表情是用户要她应的，所以跟她的回答一样：隐藏、免打扰、开会、全屏时照样出声，也会打断她正在说的话。同一段不连着放两次。回复语言不是中文时只放没有词的短声；用户改了称呼时，叫旧称呼的录音不放。
- 她的下一句合成语音（回复、播报、到点的提醒、想法）等正在放的录音结束；静音、隐藏、换角色和用户打断会马上停掉录音。

### 语言

Breeze 只说 `zh` 和 `en`。声线语言是别的（如 `ja`）时，`unsupported:language_unsupported`，这个角色只出文字；用户可在「功能 › 语音」换 GPT-SoVITS。回复语言是 Breeze 不会说的（日语）时，那句回复或播报只出文字；agentd 每次运行在第一句这样的话后发一次 `/feed` 事件 `voice_unspoken`，外壳用一张卡片说明，卡片在用户面前收起后记 `voice_unspoken_told`，以后不再出。

### 与本机动作生成的显存交接

Windows 上，同时满足以下条件时动作生成走 `daemon/start_motion.py` 的 `HandedOff`：`motion_generation` 插件开着，动作服务是 agentd 自己运行的组件，或地址是回环地址，provider 是 `breeze_cpp`，且有 `--breeze-server`。没有 Breeze 声音时它不读设备也不卸载；`breeze-server --list-devices` 读一次，它用的卡（第一块独显，没有就第一块集显）总显存超过当前动作模型的阈值（ARDY 8.5 GiB、HY-Motion Lite 12.5 GiB、HY-Motion 13.5 GiB）时也直接生成。地址由用户填写、在这个端口上应答的程序又是 SSH 客户端（`ssh.exe`、`plink.exe`、`putty.exe`）时，服务在另一台电脑上，也直接生成；别的转发工具认不出来，按本机处理。小卡上，她要念的一轮还没结束、声音还没放完或用户正在试听时，`generate` 以 `busy` 失败，她用现成的动作；被拒的描述最多留 4 个，她说完后由 `Performer` 逐个做进动作库，用户停止、切换角色或清除上下文时丢掉；其余时候先停 Breeze 的进程再生成，期间来的句子等到生成结束，或等到过期，以 `engine_not_ready` 失败。读设备失败时按小卡处理，下次再读。生成结束后由等着的或下一句话再起进程。macOS 不交接。`/diag/state` 的 `connections.tts.unloaded` 告诉是否让出了显存。

### 请求冲突

`breeze-server` 一次只做一个请求：句子被中途打断后，它可能还在做上一句，这时新请求得到 409。agentd 每 0.1 秒重发一次，最多 1.5 秒，仍是 409 才以 `http_409` 失败；其他非 200 状态直接以 `http_<状态>` 失败，响应体的前 200 个字符记进日志。流没有以结束块收尾（`breeze-server` 合成失败时直接断开）算 `bad_stream`；120 秒收不到一个字节算 `engine_broke`，这时 agentd 不管 `/health` 怎么答，都结束进程并按崩溃重启，下一句等新进程。每一句都被下一句打断时也算得到：`gsv_server` 上各句白等的时间累加，`breeze-server` 从第一个 409 起 120 秒没有接过一句，也同样重启。
