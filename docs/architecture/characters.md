# 角色包工具与动作生成

[English](characters.en.md) · [文档索引](../README.md)

角色库和角色包的格式由 `agent/agentd/character_library.py` 校验。

## 构建工具

`characters/build.py` 是角色包构建工具的统一入口：`python3 -I characters/build.py <tool> [args...]` 运行 `characters/agentic_complex_build/<tool>.py`。外部动作导入（`import_motion`、`import_vmd`）见[导入外部动作](../guides/motion-import.md)。

## 角色库

仓库里没有角色，也没有角色库。角色包在运行时导入本机的角色库。不带 `--character-catalog` 启动、也没设 `AGENTD_DEV_CATALOG` 的 agentd 没有角色库，启动后没有角色，和空角色库一样。

## 原生包打包

`characters/packaging/native_bundle.py` 按显式绑定 SHA 的输入新建一个包目录，`characters/packaging/pack_v2.py convert` 把它转成角色包文件（每个角色一个 `.acchar`：不压缩的 zip，条目名可读）。它原样复制表现文档（`presentation.json`）、actor archive、draw 清单、programs 和 payload。生成的光照/HDRI 描述文件会改写路径，SHA 随之级联变化。打包和校验不启动 Metal、不联网、不启动宿主。

在 `characters/` 目录下运行：

```sh
python3 packaging/native_bundle.py build --recipe RECIPE.json --output NEW_DIRECTORY
python3 packaging/native_bundle.py verify NEW_DIRECTORY --deny-external-reads
```

- 包根的 `bundle.json` 里，角色的条目只用 `{"file": ...}` 指向它的文档（`presentation`、`actor_archive`、`source`、`library`、`graph`、`lighting`，可选 `library_ssaa1` 和 `vulkan_frame`），没有 `sha256`、`byte_count`、`files`。表现文档 `presentation.json` 在包根，它的行（`render`、`animation.palette_contract`、`animation.data`、`interaction.data`）也只用 `file`，写从包根起的条目名（如 `animation/actions.json`）：读者按条目名打开，检查它的 JSON 和字段；加载包时不算哈希。文档之间不用 SHA-256 互相绑定（frame graph 不带 `manifest_sha256`，表现文档不带 source 身份）；文档按名字查找而找不到时报错，错误里写明文档和名字。
- 动作 clip 的文件是 `actor/clips/<动作名>.{json,keys,oracle}`，表情 clip 是 `animation/facial-clips/<timeline>.<name>.json`（没有 timeline 时 `<name>.json`）。名字必须匹配 `^[A-Za-z0-9_.-]{1,120}$`，同一目录里不分大小写不重名；写入时不满足就报 `unsafe_clip_name` 或 `clip_name_collision`。
- `verify` 和 `prune` 接受解开的包（包根有 `character.json`，引用写从包根起的条目名）或 `build` 写出的 bundle 目录。有打包文件没有任何运行时文档引用到时，`verify` 报错；导入报告 `provenance/*.json`（服装、VMD、动作导入）按名字被读取，算作引用到。它还检查默认外观下默认动作完全备好；调用方用 `required` 传入其他外观时，这些外观也要备好：换装工具传入武器开关的两个外观。包里没有 coverage 收据。改包的工具在重新列出文件之前调用 `prune`：它删掉没有运行时文档引用到的文件和因此变空的目录。
- frame graph 不是 `neutral_package.emit_metal` 的写法时，`build` 拒绝；Windows 打包器按这种写法把它拆成中性包。改 frame graph 的工具用 `write_neutral` 按这种写法写回。包里不带中性包。
- 条目还可以有 `vulkan_frame`：Windows 渲染器的帧表 `vulkan/frame.bin`（magic `EFWVKP01`，程序是游戏原版 SPIR-V），放在包里，`vulkan/` 下的其余数据（`actor`、`materials`、`shaders` 等）按名字存放，程序按名字指向，不以 SHA-256 为键；格式定义在 `characters/packaging/package_format.py`。`build` 不写它。条目有它时，`verify` 要求帧表的 magic 和版本是 `package_format.MAGIC`、`VERSION`，表头记的长度与文件相符、各表都在文件内，每条 blob 记录的名字通过 `blob_name_ok` 并指向角色目录里一个列出的文件。blob 记录只有名字和大小，没有 SHA-256；大小由 Windows 渲染器加载时检查。`write_neutral` 会去掉 `vulkan_frame`，因为帧表是从旧 graph 建的。

## 动作生成服务

`motion/` 提供 NVIDIA ARDY（默认，`ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60`）与 Kimodo 的参考实现，按文字描述生成 SOMA-30 动作。agentd 的「模型生成」动作来源可接入兼容服务。[外接动作生成接口](motion-provider.md)

| 文件 | 内容 |
|---|---|
| `server.py` | HTTP 服务：`GET /v1/health`、`GET /v1/skeleton`、`POST /v1/generate`，每个请求都要带 `Authorization: Bearer <token>`；默认 `--backend ardy`（4 步自回归扩散），也支持 `--backend kimodo` 和 `--backend both` |
| `backend_ardy.py` | ARDY 与文本编码（`--text-encoder torch`、`llama` 或 `adapter`；前两种用 Qwen3-8B）的加载和生成 |
| `backend_both.py` | `--backend both`：ARDY 与 Kimodo 在同一服务里共用 ARDY 的文本编码，原地动作和连续几个动作由 Kimodo 生成，走向某处的单个动作和路线由 ARDY 生成 |
| `text_encoder_llama.py` | 跑在 llama.cpp `llama-server` 上的 Qwen3-8B GGUF 文本编码（Windows 用 Vulkan，macOS 用 Metal），由 `server.py --text-encoder llama` 使用 |
| `text_encoder_adapter.py` | Qwen3-Embedding-0.6B + kimodo-qwen3-0.6b 适配层文本编码器（torch），由 `server.py --text-encoder adapter` 在进程内运行 |
| `text_encoder_mlx.py` | 文本编码器共用的嵌入缓存、按需加载与空闲释放，以及 Apple Silicon 上用 MLX 把中文动作描述译成英文 |
| `backend_kimodo.py` | Kimodo 与 Qwen3-8B 文本编码的加载和生成 |
| `geometry-prompts.json` | 启动时预编码的几何提示词（`--warm-prompts`） |
| `bench.py` | 验收基准 |
| `lora/train.py` | Kimodo LoRA 微调，结果由 `server.py --backend kimodo --lora` 合入 |

起服务：

```sh
python3 -I -u motion/server.py --token-file <token> --host 127.0.0.1 --port 48830 --device mps \
  --warm-prompts motion/geometry-prompts.json
```

后端需要环境变量 `CHECKPOINTS_DIR`（或 `CHECKPOINT_DIR`）、`MOTION_QWEN`、`MOTION_QWEN_PROJECTION` 和 `HF_HUB_OFFLINE=1`，含义见 `motion/backend_ardy.py` / `motion/backend_kimodo.py` 开头；`server.py` 的参数见它开头的 usage。

Apple Silicon Mac 上用 Python 3.12 运行一次 `motion/setup_mac.py <部署目录>`：它建 `<部署目录>/venv`，装带 hash 的 `motion/requirements-mac.lock` 和 ARDY（与 `setup_windows.py` 同一提交），把 ARDY 权重、Qwen3-Embedding-0.6B、kimodo-qwen3-0.6b 适配层和转成 MLX 的 Qwen3.5-2B 放到 `<部署目录>/models`，最后打印 `motion/run_mac.sh` 的本机命令。Windows 用 `motion/setup_windows.py`，见[外接动作生成接口](motion-provider.md)。

## 视频动捕服务（可选扩展）

`mocap/` 是视频动作捕捉服务，插件 `motion_capture` 默认关闭。`services.mocap` 默认是 `app`：外壳给 agentd 传 `--mocap-app`，agentd（`agent/agentd/mocap/installed.py`）用组件 `service.mocap` 里的 Python 和模型，运行 app 自带的 `mocap/server.py`（在 agentd 组件的 `payload/services/mocap`）。它在第一次用到时启动，最后一次用完 5 分钟后停下，监听一个空闲的本机端口。组件没装时原因是 `no_service`。也可以像 `tts` 与 `motion` 一样改成直连地址、SSH 或本机命令，连自己部署的服务。角色页「舞蹈 → 视频动捕」支持实时屏幕/窗口共享跟跳与本地视频。

| 文件 | 内容 |
|---|---|
| `server.py` | HTTP 服务：`GET /health`、`POST /v1/analyze`（整段视频/URL 分析）、`GET /v1/stream`（WebSocket，实时逐帧因果推理）；带 `--token-file` 启动时均校验 `Authorization: Bearer <token>`，不带则不校验 |
| `backend_instant.py` | 因果单帧与整段 InstantHMR（CoreML/CUDA/CPU）身体 + MediaPipe 面部表情；整段视频另用 FAH 算手指 |
| `backend_gemx_fah.py` | 高精度 GPU 后端接口适配（GEM-X 身体 + FAH 手） |
| `fah_hands.py` | 两个后端共用的 FAH 手部：加载、选设备、每帧取手并换成相对手腕的 Y 向上坐标 |
| `face_mapper.py` | 混合表情与视线到语义通道（视线、眨眼、元音、情绪）的映射；agentd 的重定向再按角色的 `original-face-controls.json` 映射到原生控制量 |

实时跟跳走两段 WebSocket：外壳到 agentd 的 `GET /mocap/live/stream`，agentd 到动捕服务的 `GET /v1/stream`。两段的二进制消息相同：5 个 8 字节小端浮点数加 JPEG，依次是距上一帧的秒数，和这张图在整个窗口里的左、上、右、下（占整个窗口的比例）；选项用文本消息发，对之后的画面生效。服务读完一帧，agentd 就向外壳要下一帧，同时把这一帧适配到当前角色，所以识别和适配同时进行，也没有画面排队。外壳等窗口有新画面才取，直接读采集轨道，不经过 `<video>`。

服务先比较两张整窗画面，会变的那一块就是视频，相机参数按这一块算；网页上视频以外的人不算。它跟住视频里动得最多的一个人，并在每次应答里给出下一帧要取的区域：人的周围，这样人在图里更大；每 2 秒取一次整窗，看视频有没有移动。看不到人时不给姿态，她保持片刻后回到自己的动作；这个人离开 1 秒以上、镜头切换后不在画面里，或者连续两次整窗比较时别人的动作都是他的 4 倍以上，才换人。连接关闭即结束，服务随之丢掉这条流的跟踪状态。

起服务（本机 `instant` 示例）：

```sh
python3 -I -u mocap/server.py --backend instant --host 127.0.0.1 --port 48840
```

Apple 芯片的 Mac 用 Python 3.12 运行一次 `mocap/setup_mac.py <部署目录>`，Windows（NVIDIA 显卡，驱动 580 或更新）运行 `mocap/setup_windows.py <部署目录>`。两者做同样的事：先列出要下载什么、占多少空间并问是否继续（`--yes` 不问）；建 `<部署目录>/venv`，按 hash 装 `mocap/requirements-mac.lock` 或 `requirements-windows.lock`；下载固定提交的 InstantHMR 代码到 `<部署目录>/InstantHMR`，下载 `instant` 的四个模型到 `<部署目录>/weights`（发布方给了 sha256 的就校验）；最后加载一次模型，没跑在 Core ML 或 CUDA 上就报错。Mac 上 Core ML 在这一步编译模型，要一分钟以上，不留到第一次跟跳。再次运行保留已有的文件，最后打印本机命令，填进设置的「命令」一栏。GEM-X 和 FAH 的代码与模型不下载，命令里已指向 `<部署目录>` 下的 `GEM-X` 和 `FAH`。

Windows 的锁与 Mac 是同一组直接依赖，不含 Core ML；torch 来自 PyTorch 官方的 CUDA 13.2 索引，`onnxruntime` 换成同为 CUDA 13 的 `onnxruntime-gpu`。`mocap/run_windows.bat <python> <权重目录> <端口> [server.py 选项]` 以 `--device cuda` 运行 `server.py`；Mac 的命令直接运行 `server.py`。要校验令牌时在命令末尾加 `--token-file <令牌文件>`，设置里填同一个令牌。锁的生成命令写在两个 `requirements-*.in` 开头。

`auto` 只在有 CUDA 时默认用 `gemx_fah`，Mac 上默认 `instant`：身体是 InstantHMR，手是 FAH。

- **手部（FAH）**：`--weights-dir` 下有 `fah/fah/model.pt`（或 `fah/fah-s/model.pt`）和 `sam-3d-body-dinov3/model_config.yaml` 时，`instant` 在 `/v1/analyze` 里每帧额外跑 FAH，npz 带 `hands_left`、`hands_right`、`hands_valid`；开启手指识别但缺少这些文件时，重定向用 MHR-70 自带的手指点。关闭手指识别后，视频和实时跟跳都保留手腕动作，手指回到自然姿势。返回的 `has_hands` 表示实际有手指动作数据参与重定向。FAH 用 `--fah-repo` 指向的 FAH 代码，首次 analyze 时加载。`/v1/health` 的 `hands_ready` 表示这些文件是否齐全。实时 `/v1/stream` 不跑 FAH（每帧耗时会超过身体模型本身）。
- **设备**：FAH 在有 CUDA 时用 CUDA；Mac 上有 Core ML 导出时用 Core ML，没有则用 MPS；否则 CPU。`--device cpu` 时 FAH 也用 CPU。`gemx_fah` 的 FAH 部分同样这样选，GEM-X 身体仍是 CUDA 或 CPU。
- **Core ML 导出（Mac 上一次性准备）**：在装了 `coremltools`（FAH 的 `coreml` extra）的同一环境里，构建一次，产物写到 `<weights-dir>/fah/coreml/`。FAH-L 大约要构建两分钟以上，峰值内存约 9 GB，产物有数 GB，所以不在 analyze 请求里构建：

  ```sh
  PYTHONPATH=<FAH 仓库> python3 -m fah.build_coreml --backbone l --weights <weights-dir>/fah --sam3d <weights-dir>/sam-3d-body-dinov3
  ```

  `--backbone l` 对应 `fah/fah`，只有 FAH-S 权重时用 `--backbone s`。

## 测试

角色工具测试使用已装好 NumPy 的 agentd 环境。

```sh
cd characters/Tests/Python && ../../../agent/.venv/bin/python -I -m unittest discover -s . -p 'test_*.py'
```

动作生成服务的测试：

```sh
cd motion && python3 -I -m unittest discover -s tests
```
