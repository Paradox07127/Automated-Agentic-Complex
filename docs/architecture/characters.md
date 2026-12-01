# 角色包工具与动作生成

[English](characters.en.md) · [文档索引](../README.md)

角色库和角色包的格式由 `agent/agentd/character_library.py` 校验。

## 构建工具

`characters/build.py` 是角色包构建工具的统一入口：`python3 -I characters/build.py <tool> [args...]` 运行 `characters/agentic_complex_build/<tool>.py`。外部动作导入（`import_motion`、`import_vmd`）见[导入外部动作](../guides/motion-import.md)。

## 样例角色库

`characters/sample-library/` 是公开版的纯文字角色 `aide`（助手）组成的样例库。不带 `--character-catalog` 启动、也没设 `AGENTD_DEV_CATALOG` 的 agentd 读它的 `current.json`。`packages/aide/<sha256>/` 是可以在 app 里导入的样例角色包。

源文件在 `characters/sample-character/`（`character.json`、`persona/card.json`、`persona/lore.json`）。`characters/sample-library/` 里的文件都是 `agent/agentd/character_tool.py compose` 的产物，不要手改。

改了人设卡或设定后，在仓库根先刷新 `character.json` 里的 SHA-256 和字节数：

```sh
python3 -I -c 'import hashlib,json,pathlib;r=pathlib.Path("characters/sample-character");p=r/"character.json";d=json.loads(p.read_text());[x.update(sha256=hashlib.sha256((r/x["file"]).read_bytes()).hexdigest(),byte_count=(r/x["file"]).stat().st_size) for x in d["inventory"]+list(d["components"]["persona"].values())];p.write_text(json.dumps(d,ensure_ascii=False,indent=2)+"\n")'
```

再重新生成样例库：

```sh
out=$(mktemp -d)/lib && agent/.venv/bin/python3 -I agent/agentd/character_tool.py compose --package characters/sample-character --default aide --output "$out" && find characters/sample-library -mindepth 1 -delete && cp -R "$out"/ characters/sample-library/
```

## 原生包打包

`characters/packaging/native_bundle.py` 按显式绑定 SHA 的输入新建一个目录。它原样复制表现文档（`presentation.json`）、actor archive、draw 清单、programs 和 payload。生成的光照/HDRI 描述文件会改写路径，SHA 随之级联变化。打包和校验不启动 Metal、不联网、不启动宿主。

在 `characters/` 目录下运行：

```sh
python3 packaging/native_bundle.py build --recipe RECIPE.json --output NEW_DIRECTORY
python3 packaging/native_bundle.py verify NEW_DIRECTORY --deny-external-reads
python3 -m unittest discover -s packaging -p 'test_*.py'
```

- 角色在 `bundle.json` 里的条目用 `file`、`sha256`、`byte_count` 指向它的文档（`presentation`、`actor_archive`、`source`、`library`、`graph`、`lighting`，可选 `library_ssaa1` 和 `vulkan_frame`），`files` 列出每个打包文件和它的 SHA-256；文档指向的每个 blob 也带自己的 SHA-256。表现文档 `characters/<id>/presentation.json` 只用 `file` 指向自己的文档（`render`、`animation.palette_contract`、`animation.data`、`interaction.data`），路径相对它旁边的 `render/`、`animation/`、`interaction/`：读者按路径打开文件，检查它的 JSON 和字段；这类行若仍带 `sha256`，不检查。文档之间不用 SHA-256 互相绑定（frame graph 不带 `manifest_sha256`，表现文档不带 source 身份）；文档按名字查找而找不到时报错，错误里写明文档和名字。
- 动作 clip 的文件是 `actor/clips/<动作名>.{json,keys,oracle}`，表情 clip 是 `animation/facial-clips/<timeline>.<name>.json`（没有 timeline 时 `<name>.json`）。名字必须匹配 `^[A-Za-z0-9_.-]{1,120}$`，同一目录里不分大小写不重名；写入时不满足就报 `unsafe_clip_name` 或 `clip_name_collision`。
- 有打包文件没有任何运行时文档引用到时，`verify` 报错。它还检查默认外观下默认动作完全备好；调用方用 `required` 传入其他外观时，这些外观也要备好：换装工具传入武器开关的两个外观。包里没有 coverage 收据。改包的工具在重新列出文件之前调用 `prune`：它删掉没有运行时文档引用到的文件和因此变空的目录。
- frame graph 不是 `neutral_package.emit_metal` 的写法时，`build` 拒绝；Windows 打包器按这种写法把它拆成中性包。改 frame graph 的工具用 `write_neutral` 按这种写法写回。包里不带中性包。
- 条目还可以有 `vulkan_frame`：Windows 渲染器的帧表 `vulkan/frame.bin`（magic `EFWVKP01`，程序是游戏原版 SPIR-V），放在同一个角色目录里，格式定义在 `characters/packaging/package_format.py`。`bundle.json` 列出它和 `vulkan/blobs/`。`build` 不写它。条目有它时，`verify` 要求帧表的 magic 和版本是 `package_format.MAGIC`、`VERSION`，每条 blob 记录的名字通过 `blob_name_ok`，指向角色目录里一个列出的文件，且 SHA-256 和大小与记录相符。写入方把帧表头的 `scene_sha256` 和 `manifest_sha256` 写成全零，没有读者检查它们。`write_neutral` 会去掉 `vulkan_frame`，因为帧表是从旧 graph 建的。
- 私有渲染器里的 `host_inputs.py`（不在本仓库）校验包，然后打印宿主现有的启动参数，不启动任何东西。JSON 里的 `argv` 可直接用于 `subprocess.run([host, *argv, ...])`，不经 shell。角色 id 取自包目录，没有内置角色列表；未知 id 报错。

## 动作生成服务

`motion/` 提供 NVIDIA Kimodo 的参考实现，按文字描述生成 SOMA-30 动作。agentd 的「模型生成」动作来源可接入兼容服务。[外接动作生成接口](motion-provider.md)

| 文件 | 内容 |
|---|---|
| `server.py` | HTTP 服务：`GET /v1/health`、`GET /v1/skeleton`、`POST /v1/generate`，每个请求都要带 `Authorization: Bearer <token>` |
| `backend_kimodo.py` | Kimodo 与 Qwen3-8B 文本编码的加载和生成 |
| `geometry-prompts.json` | 启动时预编码的几何提示词（`--warm-prompts`） |
| `bench.py`、`latency.py` | 验收基准和经 agentd 的端到端延迟测量 |
| `lora/train.py` | LoRA 微调，结果由 `server.py --lora` 合入 |

起服务：

```sh
python3 -I -u motion/server.py --token-file <token> --host 127.0.0.1 --port 48830 --device mps \
  --warm-prompts motion/geometry-prompts.json
```

后端需要环境变量 `CHECKPOINT_DIR`、`CHECKPOINTS_DIR`、`MOTION_QWEN`、`MOTION_QWEN_PROJECTION` 和 `HF_HUB_OFFLINE=1`，含义见 `motion/backend_kimodo.py` 开头；`server.py` 的参数见它开头的 usage。

## 视频动捕服务（可选扩展）

`mocap/` 是外置视频动作捕捉服务，不随 `Agentic Complex.app` 打包；默认插件 `motion_capture` 为关闭、默认配置 `services.mocap` 为 `off`，按需在设置中像 `tts` 与 `motion` 一样启用并配置直连地址、SSH 或本机命令。角色页「动作 → 动捕」支持实时屏幕/窗口共享跟跳、本地视频与网页链接抓取。

| 文件 | 内容 |
|---|---|
| `server.py` | HTTP 服务：`GET /health`、`POST /v1/analyze`（整段视频/URL 分析）、`POST /v1/frame`（单帧实时因果推理）、`POST /v1/stream/reset`，均校验 `Authorization: Bearer <token>` |
| `backend_instant.py` | 因果单帧与整段 InstantHMR（CoreML/MPS/CPU）+ MediaPipe 面部表情与 3D 手部追踪 |
| `backend_gemx_fah.py` | 高精度 GPU 后端接口适配 |
| `face_mapper.py` | 混合表情与视线到角色原生 `original-face-controls.json` 映射 |

起服务（本机 `instant` 示例）：

```sh
python3 -I -u mocap/server.py --backend instant --host 127.0.0.1 --port 48840 --token-file <token>
```

## 测试

`characters/` 的 Python 测试需要 NumPy，用[导入外部动作](../guides/motion-import.md#工具环境)里建的 pipeline 环境：

```sh
cd characters/Tests/Python && ../../../.local/venvs/pipeline/bin/python3 -I -m unittest discover -s . -p 'test_*.py'
```

动作生成服务的测试；`test_lora.py` 需要 PyTorch，缺时这一项报导入错误：

```sh
cd motion && python3 -I -m unittest discover -s tests
```
