# 外接动作生成服务

[English](motion-provider.en.md) · [文档索引](../README.md)

在「功能 › 动作生成」配置地址和令牌，支持直连或本机命令。「测试连接」（`POST /motion/test`）依次检查服务健康、格式声明和骨架，再以固定种子生成一段 2 秒动作并为当前角色重定向，返回生成与重定向的耗时，或失败原因码；整次测试受 30 秒试播预算约束，可使用页面上尚未保存的令牌。「角色 › 动作」中的生成试播会走完整路径，包括生成、重定向和播放。ARDY（`ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60`，默认）和 Kimodo 是这个接口的参考实现，其他模型可用适配器输出相同格式。替换地址或骨架版本后重启后台服务，使骨架与角色校准缓存一起更新。

角色的动作库在后台状态目录 `motion-tried/<角色 id>/`，每段动作一个子目录（`meta.json`、`keys.bin`，有走位的另有 `tracks.json`），`index.json` 每段一行：`id, prompt, key, source, length_s, checks, created, played, plays, kept, path, rig`（`path` 是走位路径的凸包顶点，用来判断能否在舞台内走开，不走位为 `null`；`rig` 是生成时骨架各节点路径按顺序的哈希）；`rig` 与当前角色包不同的动作仍列出，但只能删除；旧布局每个包版本一个目录，第一次读取时并入这里，其中不是当前安装版本的动作 `rig` 为 `null`；`plays`、`played` 只在渲染器回执 `running` 时计数，Spatial 接收或渲染器拒绝都不算。来源有三种：「角色 › 动作」试播（`try`，与对话一样生成，首尾不固定姿势，由渲染器混合进出；没通过的质量检查记在 `checks`，这样的一段只能在动作库里手动播放，对话复用和空闲动作都不选；辅助骨超出角色自己动作里的范围或有骨头一帧转过 60° 的一段重做后（见[走位与重做](#走位与重做)）仍不过就报「生成的动作无法适配当前角色的骨骼」，不入库），对话中 `[motion:...]` 生成并被 Spatial 接收的动作和它的后台变体（`chat`），以及她空闲时自己预生成的动作（`ambient`）；不写入记忆的轮次（如插件动作发起的）不入库。`key` 是提示词的归一化：小写、去标点、合并空白、去掉开头的 `a person ` / `she ` / `her `；多段动作的 `key` 由每段的归一化加秒数组成（`waves|2 > bows|5`），段落相同而秒数不同是两条。未收藏的只留最近生成的 10 段：每次写索引（入库、取消收藏、播放计数）和本进程第一次读某个角色的动作库时删除最早生成的，刚交给宿主不到 6 秒的那段除外，宿主还要取它的文件；收藏的不占这 10 段，最多 200 段，满了拒绝再收藏。`index.json` 读不了，或其中有一行缺少上述任一字段（`path`、`rig` 除外）时，动作库读作空：其中的动作不再列出、复用或播放；文件修好之前不写入任何改动，新动作不入库，原索引和动作目录保持原样。

对话中的标记与角色动作表里某个动作的短语或名字完全一致（大小写、空白和句末标点不计）时播放那个动作，用户关掉的不播；系统提示里除了短语，还列出没有短语的动作和用户起过名的动作的名字。其余标记须是英文，然后查库：同一 `key` 有通过质量检查、且从她现在的位置走得开的库存时直接把其中最久未播的那段交给 Spatial，不调动作生成服务，trace `motion.published` 带 `cached: true`；该 `key` 不足 3 段、没有动作在生成、插件开启、服务有地址且上次就绪时，后台再生成一段新种子的变体入库但不播放。`agent/agentd/motion/acts.json` 列出在服务上试过的动作：生成驱动角色的系统提示在她自己的游戏动作之外给出其中做得出的，并说明模型仍可自己写；标记是表中某个动作的说法时，用试过的写法（`ask`）发给服务，其余标记用原词；发送前统一写成以 `A person` 开头、句号结尾的句子（已以 `a person`、`the girl` 这类主语开头的不加）。生成驱动的每轮尾部（不在系统提示里）列出库中最多 12 条通过质量检查的提示词，收藏优先、再按播放次数，让模型意思相同时照抄原词；最近几轮用过的提示词不在这份列表里。

一个标记可以写最多 3 段先后做的动作：`[motion:stretches her arms up|2 > waves with her right hand|2]`，每段 1–6 秒，合计不超过 10 秒，否则整个标记丢弃。各段用 `segments` 一次发给服务，得到一段连续的动作，作为一段播放和入库；库、trace 和界面显示的提示词是 `stretches her arms up > waves with her right hand`。只有一段时才与动作表比对。标记只用来做动作，换位置只有 `avatar_move`。

`PUT /motion/settings` 的 `parameters`（`steps`、`text_weight`、`path_weight`）是用户选的生成参数，未列出的用服务的默认值；`GET` 另返回 `ranges`，即服务最近一次 health 声明的 `parameters`，服务答复过才有。有 `ranges` 时超出范围的值返回 400 `{"error": "invalid_parameters"}`；没有时只检查名称、类型和有限。范围外的已存值照原样返回，发送时夹到范围内。

### 走位与重做

标记生成的动作若离开起点或转身超过阈值，重定向器另出一份 tracks（`GET /motions/<id>/tracks`）：`path` 是每帧相对起点的 `[x, z]`（米，+x 为她的右手侧，+z 为她的正前方），`yaw` 是每帧相对起始朝向的角度（度，正值朝她的右侧），`meta.json`、`keys.bin` 中的姿势不含这段位移和转向。perform 的 `motion` 此时带 `travels: true`，渲染器按 tracks 移动她；原地动作没有 tracks，也没有 `travels`。

能走到哪里由渲染器在 `body_state` 中报告的舞台决定（`agent/agentd/motion/stage.py`）：路径的每一点都要在可站的深度和该深度的可见宽度之内。对话、试播和后台变体生成后都检查质量，不合格就在时间预算内重做，连第一次最多生成 3 次：

- 出界：同样的提示词和种子，加沿途的 `root` 约束（起点、每个整秒和终点）。路径取原路径缩短到最少 30% 后仍在舞台内的一条；提示词没有写明方向时还可以转向。找不到这样的路径就不再重做；加了约束仍出界则保留约束、换种子。渲染器没有报告舞台时，有走位的动作按出界处理，不重做。
- 结束时骨盆低于站姿的 85%：在末尾加一段 2 秒的「站直」；合计会超过 10 秒、段数会超过服务声明的 `segments`，或已经加过时，改换种子。
- 其他不合格：换种子。

3 次都不合格，或剩余时间不够再生成一次时，对话不播放这段动作，由分句意图驱动的游戏手势代替。

空闲动作（`agent/agentd/motion/ambient.py`）：Director 每次轮询时检查一次，角色隐藏时 Spatial 不轮询，插件 `motion_generation` 关闭时不做任何事。同时满足以下条件才预生成一段：当前角色的动作驱动为 `generated`，`motion-settings.json` 的 `ambient` 开启（默认开，`GET/PUT /motion/settings` 读写，只在生成驱动下起作用），服务有地址，用户在场，没有打字、开会、玩游戏或全屏，没有进行中的对话或语音，动作生成服务没有其他生成，机器接交流电（macOS 读 `pmset -g batt`，Windows 读 `GetSystemPowerStatus`，结果缓存 60 秒，未知按电池算），距上次尝试（无论成败）至少 600 秒，她现在能播放、未收藏的 `ambient` 来源动作少于 4 段（少于未收藏的 10 段，试播的动作总有位置）。提示词从固定的 7 条日常小动作中取库中最少的一条，时长 3–4 秒，与后台变体走同一套生成和质量检查，入库但不播放。每次开始、跳过（理由变化时记一次，「间隔未到」不记）和结束都写 trace `motion.ambient`（`started`、`skipped`、`motion_id` 或 `failed` 与 `ms`）。Director 的「坐不住」一次性动作（`fidget`，不含 `yawn` 和 `react`）出现时，若库中有通过质量检查的 `ambient` 或已收藏的动作，并且她身上没有 agentd 的行走、坐、扶边、攀爬或演出，则以 0.5 的概率改播其中最久未播的一段：与「播放」接口同一路径，触发来源为 `tick`，Spatial 把它当作她自己的行为，说话时和离场时不接收，用户或回复要求的演出可以替换它；Spatial 未接收时照常播放角色包的小动作；渲染器拒绝时 Director 不等它，收到拒绝回执后的下一次轮询补播角色包的小动作。

接口（插件 `motion_generation`）：`GET /motions/library` 返回当前角色的 `{"motions": [{id, prompt, title, source, length_s, created, plays, kept, playable, travels, action}], "recent_limit": 10}`（`playable`：生成时的骨架就是她现在的骨架；`travels`：会走动或转身；`action`：它在动作表里的动作 id，不在表里为 null），动作按创建时间倒序，`recent_limit` 是未收藏动作的上限，在动作表里的不占；`PUT /motions/library/<id>` 以 `{"kept": bool, "title": str}`（可只给一项）收藏、取消或改名，返回该行，未知 id 为 404，收藏已满为 409 `{"error": "library_full"}`；`DELETE /motions/library/<id>` 从磁盘删除，返回 204；`POST /motions/library/<id>/play` 以用户触发的 perform 交给 Spatial，返回 `{"accepted": bool, "reason"?}`：从她站的位置走不下时为 `false` 带 `no_room`，Spatial 拒绝时为 `false` 带其原因；接收后最多等 1 秒渲染器的第一条回执，`rejected` 为 `false` 带回执的原因，`prepared`、`running` 或 1 秒内没有回执为 `true`。`POST /motions/library/<id>/table`（只由外壳调用）把这段动作加入当前角色的动作表：agentd 把 `meta.json` 和 `keys.bin` 写成一个 `generated` 格式文件（见[导入外部动作](../guides/motion-import.md)），以自己的解释器参数运行 `motion_tool.py import`，成功返回它的导入结果，失败为 409 `{"error": <原因>, "detail"}`（同一段再次加入为 `already_imported`），未知 id 为 404；外壳在切换锁内调用它，之后让渲染器原地重新载入她的包（`set_character` 带 `reload`），动作表和编排即可看到这段动作。表里的片段在原地；`travels` 的动作被编排抽中、在对话里点名或在动作库里以原速播放一遍时，由库内动作带着路线播放，走不下时不抽、不播。外壳改名或删除表里的 `generated_…` 动作时，库内那一段一起改、一起删。重启后 `GET /motions/<id>/meta|keys|tracks` 仍可取到当前角色的库内动作，升级角色包后也一样；卸载角色时，只有选择同时删除其记忆和状态，才删除该角色的整个目录。宿主请求的动作和不写入记忆的轮次的实时动作只在内存中保留，内存中共留最近 16 段。

## HTTP 接口

服务接受 `Authorization: Bearer <token>`，并返回标准 HTTP 状态。外部服务可用 `503` 报告繁忙，实时动作超时时由本地动作接续。用户手动试播的生成预算是 30 秒；外壳在这条请求连续 300 秒没有收到数据时放弃。

| 请求 | 响应 |
| --- | --- |
| `GET /v1/health` | JSON，包含 `ok: true` 和 `format: "endfield-soma30-npz/v1"`，缺少 `format` 的服务不予接入。建议返回 `model`、`device`、`busy`。可选 `capabilities: {effectors, max_seconds, fps, keyframes, styles, segments}`：支持的末端关节、一次请求最长的总秒数、帧率（须为 30）、是否支持全骨关键帧起止约束、可用风格标识列表以及一次请求最多几段（未声明按 1 段）；超出声明的生成请求在本机直接拒绝，不发往服务。可选 `parameters: {steps, text_weight, path_weight}`，每项为 `{min, max, default}`：应用只发送这里声明的参数，并夹到范围内。 |
| `GET /v1/skeleton` | JSON，提供 SOMA-30 标准关节名 `names`、父节点索引 `parents`、中性关节位置 `neutral_joints`、`root_idx` 和 `foot_indices`。骨盆是根节点，父节点先于子节点，脚接触列与 `foot_indices` 顺序一致。建议使用 Kimodo 默认骨架表和中性姿势，让应用可用现有站姿校准参考。 |
| `POST /v1/generate` | JSON 请求带 `prompt`、`seconds`，或改带 `segments: [{prompt, seconds}, …]`（先后连续做的几段，合计不超过 `max_seconds`）；可选 `seed`、`steps`、`text_weight`、`path_weight`、`style`、`constraints`。成功返回 NumPy NPZ，坐标采用右手系、Y 轴向上、米，统一为 30 帧/秒。 |

请求约束描述角色动作所需的局部几何，以下以右手接触为例。

```json
{
  "prompt": "A person looks to the side and places their right hand on a rail.",
  "seconds": 3,
  "seed": 5,
  "constraints": {
    "root": [{"t": 0, "x": 0, "z": 0, "yaw": 0}],
    "effectors": [{"joint": "RightHand", "t": 1.2, "pos": [-0.42, 1.28, 0.18]}]
  }
}
```

`t` 使用秒，从第一段开头算起；`yaw` 使用弧度，正值朝角色的左侧。`steps` 是扩散步数，`text_weight`、`path_weight` 是跟随提示词和跟随约束的强度；参考实现中 ARDY 默认 8 步、最多 4 段，Kimodo 默认 50 步、最多 4 段（两个模型都加载，即 `--backend both` 时，单个原地动作和没有路线约束的多段动作由 Kimodo 做，其余由 ARDY 做；设置里的步数是 ARDY 的，Kimodo 按约三倍的步数跑）。多段时每段重新生成，开头 5 帧跟住上一段的结尾再混合；走动之后的原地动作先停步再做。两个强度都是 0–5、默认 2。末端约束支持 `Hips`、`LeftHand`、`RightHand`、`LeftFoot`、`RightFoot`。当服务声明 `capabilities.keyframes: true` 时，`constraints.keyframes` 可附带 `[ { "t": 0, "joints": [[x,y,z]×30], "rotations": [[[3×3]]×30] } ]` 用于起止姿态对齐；`style` 可指定角色风格标识。NPZ 使用一批结果，第一条是供应用播放的动作。

| 数组 | 形状 |
| --- | --- |
| `fps` | 整数标量，30 |
| `posed_joints` | `[1, frames, 30, 3]`，世界关节位置 |
| `global_rot_mats` | `[1, frames, 30, 3, 3]`，世界关节旋转 |
| `foot_contacts` | `[1, frames, 4]`，大于 0.5 表示接触 |
| `smooth_root_pos` | `[1, frames, 3]`，平滑的根轨迹，走路使用 X/Z |

参考实现见 [motion/server.py](../../motion/server.py)。Mac 本机起一个进程：[motion/run_mac.sh](../../motion/run_mac.sh) `<python> <模型目录> <令牌文件> <端口>` 以 `--text-encoder adapter` 在 ARDY 进程内运行文本编码器：Qwen3-Embedding-0.6B（`--text-model`）加 kimodo-qwen3-0.6b 适配层（`--text-projection`，LoRA 与一个映射到 ARDY 训练所用 4096 维 LLM2Vec 空间的 MLP），用 torch 跑在 MPS 上，约占 1.4 GB；含中文的提示词由 `--translate-model` 指定的 MLX 8-bit Qwen3.5-2B 先译成英文，它只在第一条含中文的新提示词到来时加载，约再占 2.2 GB。部署先用 Python 3.12 运行一次 [motion/setup_mac.py](../../motion/setup_mac.py) `<部署目录>`，它建虚拟环境、下载这些模型并把 Qwen3.5-2B 转成 MLX，最后打印本机命令，可作为外壳的本机命令。加 `--kimodo` 会再装 Kimodo（1.1 GB），`run_mac.sh … --backend both` 就同时加载两个模型，多占约 1.5 GB 内存：站着做的单个动作和没有路线约束的连续几个动作由 Kimodo 生成，它在原地动作上更贴合描述；走路、转身的单个动作和带约束的动作由 ARDY 生成。Windows 本机（NVIDIA 显卡，驱动 580 或更新）先运行一次 [motion/setup_windows.py](../../motion/setup_windows.py) `<部署目录> [--quant Q6_K]`：它在 `<部署目录>\venv` 建虚拟环境，装 PyTorch 官方的 CUDA 版 torch 和 ARDY，把 ARDY 权重、投影、Qwen 官方的 Qwen3-8B GGUF（默认 Q4_K_M）和 llama.cpp 官方的 Vulkan 版 llama-server 下载到 `<部署目录>\models`；再次运行保留已下载的文件，失败时说明是哪一步、哪个地址，最后打印本机命令。[motion/run_windows.bat](../../motion/run_windows.bat) `<python> <模型目录> <令牌文件> <端口> [server.py 选项]` 以 `--device cuda --text-encoder llama` 运行：ARDY 用 CUDA，文本编码器是 `--llama-server` 启动的一个 llama-server 进程，`--text-model` 指定 GGUF（用 Q6_K 时在选项里加 `--text-model <模型目录>\Qwen3-8B-Q6_K.gguf`），编码器加载时启动该进程、释放时结束它，放到显卡上的层数由 llama.cpp 按当时的空余显存决定（有独立显卡时不用核显）。在 8 GB 的 RTX 3070 上，ARDY 约占 1.0 GB，Q4_K_M 编码器约 5.0 GB、Q6_K 约 6.1 GB；本机语音同卡待机时 Q6_K 放不下全部层，中文翻译从约 0.3 秒变成约 2 秒，所以默认用 Q4_K_M。设置中本机命令一栏填 `"<仓库>\motion\run_windows.bat" "<部署目录>\venv\Scripts\python.exe" "<部署目录>\models" "<令牌文件>" 48830`，路径带引号；令牌文件只写一行令牌，与设置中填的令牌相同。编码器在第一个未缓存的提示词到来时加载，连续 `--text-idle-s` 秒（默认 900，0 为常驻）没有新编码即释放；编码结果写入 `--embed-cache`（两个脚本都传模型目录下的 `embed-cache.npz`，服务在文件名后加上文本模型名和 8 位哈希：`embed-cache-<文本模型>-<哈希>.npz`；最多 4096 条，最久未用先淘汰），重启后已缓存的提示词无需加载编码器。文本编码器和动作生成服务只学过英文描述，所以含中文的提示词先译成一句英文再编码：Mac 上由 Qwen3.5-2B 翻译，llama.cpp 编码器由同一个已加载的 Qwen3 翻译；`--backend kimodo` 按原文编码。缓存仍按原文存；每条新的中文提示词因此多约 0.15–0.4 秒（Mac）或 0.4–1.3 秒（Windows），Mac 上翻译模型首次加载另需约 1 秒。`GET /v1/health` 的 `text_encoder: {kind, loaded, cache_size}` 报告文本编码方式、编码器是否在内存中和缓存条数。`POST /v1/warm`（空请求体即可）立即回 202（无响应体），在后台线程加载已释放的编码器并重置空闲计时；当前角色的有效动作驱动为 generated、`motion_generation` 插件开启且配置了服务地址时，agentd 在每个聊天轮次（用户发言或她主动开口）调用语言模型之前请求一次（60 秒内至多一次），使编码器与模型写回复的 2-3 秒同时加载；Windows 上本机动作生成服务与本机 Breeze 引擎并用时不发这个请求；Windows 上冷加载约 7-9 秒，长于回复，所以释放后的第一个新提示词仍可能赶不上 4 秒预算，那一句由分句意图驱动的游戏手势代替；Mac 上的编码器加载约 0.5–1 秒。HTTP 客户端验证骨架顺序、关节集合和归档大小，重定向器进一步检查数组形状和数值。外部模型收到提示词和动作约束；窗沿定位、Windows/macOS 窗口 ID、可见范围、输入时机和最终接触约束均留在本机。自由攀窗的执行路径可以独立于外部服务运行。外部生成的窗顶坐姿循环必须在目标骨架上通过持续坐姿检查，双腿至少 80% 的帧满足坐姿阈值，否则由角色自己的坐姿接续。

## 二次元角色的动作校准

用角色自己的自然站姿建立姿势基准，在此基础上分开调整时序、躯干与末端。重定向后的二次元风格后处理在保留承重脚锁定、扶边手腕与坐姿落座的前提下，对站姿/步行腿距、直立姿态头颈前倾以及非接触上肢曲线进行校正与轻度平滑（`characters/agentic_complex_build/style_retarget.py`）。悬空的手臂可以强调动作幅度和节拍，扶边的手腕、承重脚和坐下时的骨盆则按目标角色和真实窗沿求解。先保留脚和手的接触区间，再调整肩颈停顿、上身轮廓、回望与收势，最后在当前帧重校验骨长与碰撞。以攀窗、撑起落座、轻推收势分别建立样本，覆盖左右边缘、短臂和长袖角色。

