# 外接动作生成服务

在「设置 › 服务 › 动作生成服务」配置地址和令牌，支持直连、本机命令或 SSH 隧道。「测试连接」（`POST /motion/test`）依次检查服务健康、格式声明和骨架，再以固定种子生成一段 2 秒动作并为当前角色重定向，返回生成与重定向的耗时，或失败原因码；整次测试受 30 秒试播预算约束，可使用页面上尚未保存的令牌。「角色 › 动作」中的生成试播会走完整路径，包括生成、重定向和播放。ARDY（`ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60`，默认）和 Kimodo 是这个接口的参考实现，其他模型可用适配器输出相同格式。替换地址或骨架版本后重启后台服务，使骨架与角色校准缓存一起更新。

角色的动作库在后台状态目录 `motion-tried/<角色 id>/<角色包版本>/`，每段动作一个子目录（`meta.json`、`keys.bin`），`index.json` 每段一行：`id, prompt, key, source, length_s, checks, created, played, plays, kept`；`plays`、`played` 只在渲染器回执 `running` 时计数，Spatial 接收或渲染器拒绝都不算。来源有三种：「角色 › 动作」试播（`try`，与对话一样带站姿起止关键帧生成，没通过的质量检查记在 `checks`，这样的一段只能在动作库里手动播放，对话复用和空闲动作都不选），对话中 `[motion:...]` 生成并被 Spatial 接收的动作和它的后台变体（`chat`），以及她空闲时自己预生成的动作（`ambient`）；「这一轮不记」的对话不入库。`key` 是提示词的归一化：小写、去标点、合并空白、去掉开头的 `a person ` / `she ` / `her `。未收藏的只留最近生成的 10 段：每次写索引（入库、取消收藏、播放计数）和本进程第一次读某个包版本时删除最早生成的，刚交给宿主不到 6 秒的那段除外，宿主还要取它的文件；收藏的不占这 10 段，最多 200 段，满了拒绝再收藏。入库时同一角色其他包版本中未收藏的动作一并删除，收藏的保留。`index.json` 读不了，或其中有一行缺少上述任一字段时，整份索引按空库读取：其中的动作不再列出、复用或播放，下次入库时索引只剩新的一段。

对话中的标记先匹配角色的游戏动作，未命中再查库：同一 `key` 有通过质量检查的库存时直接把其中最久未播的那段交给 Spatial，不调动作生成服务，trace `motion.published` 带 `cached: true`；该 `key` 不足 3 段、没有动作在生成、插件开启、服务有地址且上次就绪时，后台再生成一段新种子的变体入库但不播放。生成驱动的每轮尾部（不在系统提示里）列出库中最多 12 条通过质量检查的提示词，收藏优先、再按播放次数，让模型意思相同时照抄原词。她主动开口的一轮（`proactive`、`ritual`）在生成驱动下改用更明确的提示，请模型在开场带一个问候或小动作的标记。

空闲动作（`agent/agentd/motion/ambient.py`）：Director 每次轮询时检查一次，角色隐藏时 Spatial 不轮询，插件 `motion_generation` 关闭时不做任何事。同时满足以下条件才预生成一段：当前角色的动作驱动为 `generated`，`motion-settings.json` 的 `ambient` 开启（默认开，`GET/PUT /motion/settings` 读写，只在生成驱动下起作用），服务有地址，用户在场，没有打字、开会、玩游戏或全屏，没有进行中的对话或语音，动作生成服务没有其他生成，机器接交流电（macOS 读 `pmset -g batt`，Windows 读 `GetSystemPowerStatus`，结果缓存 60 秒，未知按电池算），距上次尝试（无论成败）至少 600 秒，当前包版本中 `ambient` 来源的动作少于 4 段（少于未收藏的 10 段，试播的动作总有位置）。提示词从固定的 7 条日常小动作中取库中最少的一条，时长 3–4 秒，生成前按需由服务启动器拉起服务，与后台变体走同一套生成和质量检查，入库但不播放。每次开始、跳过（理由变化时记一次，「间隔未到」不记）和结束都写 trace `motion.ambient`（`started`、`skipped`、`motion_id` 或 `failed` 与 `ms`）。Director 的「坐不住」一次性动作（`fidget`，不含 `yawn` 和 `react`）出现时，若库中有通过质量检查的 `ambient` 或已收藏的动作，并且她身上没有 agentd 的行走、坐、扶边、攀爬或演出，则以 0.5 的概率改播其中最久未播的一段：与「播放」接口同一路径，触发来源为 `tick`，Spatial 把它当作她自己的行为，说话时和离场时不接收，用户或回复要求的演出可以替换它；Spatial 未接收时照常播放角色包的小动作；渲染器拒绝时 Director 不等它，收到拒绝回执后的下一次轮询补播角色包的小动作。

接口（插件 `motion_generation`）：`GET /motions/library` 返回当前角色当前包版本的 `{"motions": [{id, prompt, source, length_s, created, plays, kept}], "recent_limit": 10}`，动作按创建时间倒序，`recent_limit` 是未收藏动作的上限；`PUT /motions/library/<id>` 以 `{"kept": bool}` 收藏或取消，返回该行，未知 id 为 404，收藏已满为 409 `{"error": "library_full"}`；`DELETE /motions/library/<id>` 从磁盘和内存删除，返回 204；`POST /motions/library/<id>/play` 以用户触发的 perform 交给 Spatial，返回 `{"accepted": bool, "reason"?}`：Spatial 拒绝时为 `false` 带其原因；接收后最多等 1 秒渲染器的第一条回执，`rejected` 为 `false` 带回执的原因，`prepared`、`running` 或 1 秒内没有回执为 `true`。`POST /motions/library/<id>/table`（只由外壳调用）把这段动作加入当前角色的动作表：agentd 把 `meta.json` 和 `keys.bin` 写成一个 `generated` 格式文件（见[导入外部动作](../guides/motion-import.md)），以自己的解释器参数运行 `motion_tool.py import`，成功返回它的导入结果，失败为 409 `{"error": <原因>, "detail"}`（同一段再次加入为 `already_imported`），未知 id 为 404；外壳在切换锁内调用它，之后重启渲染进程，动作表和编排即可看到这段动作。重启后 `GET /motions/<id>/meta|keys` 仍可取到当前角色当前包版本的库内动作；升级角色包后旧版本的动作不再提供；收藏的留在磁盘上，未收藏的在新版本第一次入库时删除；卸载角色时删除该角色的整个目录。宿主请求的动作和「这一轮不记」的实时动作只在内存中保留，内存中共留最近 16 段。

## HTTP 接口

服务接受 `Authorization: Bearer <token>`，并返回标准 HTTP 状态。外部服务可用 `503` 报告繁忙，实时动作超时时由本地动作接续。用户手动试播的生成预算是 30 秒，不含按需拉起服务的时间（最多 200 秒）；外壳为这条请求最多等 300 秒。

| 请求 | 响应 |
| --- | --- |
| `GET /v1/health` | JSON，包含 `ok: true` 和 `format: "endfield-soma30-npz/v1"`，缺少 `format` 的服务不予接入。建议返回 `model`、`device`、`busy`。可选 `capabilities: {effectors, max_seconds, fps, keyframes, styles}`：支持的末端关节、单段最长秒数、帧率（须为 30）、是否支持全骨关键帧起止约束以及可用风格标识列表；声明后，超出范围的生成请求在本机直接拒绝，不发往服务。 |
| `GET /v1/skeleton` | JSON，提供 SOMA-30 标准关节名 `names`、父节点索引 `parents`、中性关节位置 `neutral_joints`、`root_idx` 和 `foot_indices`。骨盆是根节点，父节点先于子节点，脚接触列与 `foot_indices` 顺序一致。建议使用 Kimodo 默认骨架表和中性姿势，让 Endfield 可用现有站姿校准参考。 |
| `POST /v1/generate` | JSON 请求带 `prompt`、`seconds`，可选 `seed`、`steps`、`style`、`constraints`。成功返回 NumPy NPZ，坐标采用右手系、Y 轴向上、米，统一为 30 帧/秒。 |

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

`t` 使用秒，`yaw` 使用角度，正值朝角色的左侧。末端约束支持 `Hips`、`LeftHand`、`RightHand`、`LeftFoot`、`RightFoot`。当服务声明 `capabilities.keyframes: true` 时，`constraints.keyframes` 可附带 `[ { "t": 0, "joints": [[x,y,z]×30], "rotations": [[[3×3]]×30] } ]` 用于起止姿态对齐；`style` 可指定角色风格标识。NPZ 使用一批结果，第一条是供 Endfield 播放的动作。

| 数组 | 形状 |
| --- | --- |
| `fps` | 整数标量，30 |
| `posed_joints` | `[1, frames, 30, 3]`，世界关节位置 |
| `global_rot_mats` | `[1, frames, 30, 3, 3]`，世界关节旋转 |
| `foot_contacts` | `[1, frames, 4]`，大于 0.5 表示接触 |
| `smooth_root_pos` | `[1, frames, 3]`，平滑的根轨迹，走路使用 X/Z |

参考实现见 [motion/server.py](../../motion/server.py)；在 Apple Silicon 上可配合 [motion/text_encoder_mlx.py](../../motion/text_encoder_mlx.py) 以 MLX 8-bit（内存 16 GB 及以下的 Mac 用 6-bit）Qwen3-8B 独立提供文本编码，由 `server.py --text-encoder-url` 接到 ARDY MPS 后端。Mac 本机也可只起一个进程：[motion/run_mac.sh](../../motion/run_mac.sh) `<python> <模型目录> <令牌文件> <端口>` 以 `--text-encoder mlx` 在 ARDY 进程内运行同一编码器（`--text-model`、`--text-projection` 指定 Qwen3-8B 的 MLX 8-bit 量化与投影；内存 16 GB 及以下的 Mac 用 6-bit。4-bit 量化离投影训练所用的原模型太远，生成动作的偏差比换一个随机种子还大，不使用），可作为外壳的本机命令。Windows 本机（NVIDIA 显卡，驱动 580 或更新）先运行一次 [motion/setup_windows.py](../../motion/setup_windows.py) `<部署目录> [--quant Q6_K]`：它在 `<部署目录>\venv` 建虚拟环境，装 PyTorch 官方的 CUDA 版 torch 和 ARDY，把 ARDY 权重、投影、Qwen 官方的 Qwen3-8B GGUF（默认 Q4_K_M）和 llama.cpp 官方的 Vulkan 版 llama-server 下载到 `<部署目录>\models`；再次运行保留已下载的文件，失败时说明是哪一步、哪个地址，最后打印本机命令。[motion/run_windows.bat](../../motion/run_windows.bat) `<python> <模型目录> <令牌文件> <端口> [server.py 选项]` 以 `--device cuda --text-encoder llama` 运行：ARDY 用 CUDA，文本编码器是 `--llama-server` 启动的一个 llama-server 进程，`--text-model` 指定 GGUF（用 Q6_K 时在选项里加 `--text-model <模型目录>\Qwen3-8B-Q6_K.gguf`），编码器加载时启动该进程、释放时结束它，放到显卡上的层数由 llama.cpp 按当时的空余显存决定（有独立显卡时不用核显）。在 8 GB 的 RTX 3070 上，ARDY 约占 1.0 GB，Q4_K_M 编码器约 5.0 GB、Q6_K 约 6.1 GB；本机语音同卡待机时 Q6_K 放不下全部层，中文翻译从约 0.3 秒变成约 2 秒，所以默认用 Q4_K_M。设置中本机命令一栏填 `"<仓库>\motion\run_windows.bat" "<部署目录>\venv\Scripts\python.exe" "<部署目录>\models" "<令牌文件>" 48830`，路径带引号；令牌文件只写一行令牌，与设置中填的令牌相同。编码器在第一个未缓存的提示词到来时加载，连续 `--text-idle-s` 秒（默认 900，0 为常驻）没有新编码即释放；编码结果写入 `--embed-cache`（`run_mac.sh` 按编码器分文件，用 `<模型目录>/embed-cache-<编码器目录名>.npz`；`run_windows.bat` 用模型目录下的 `embed-cache.npz`；最多 4096 条，最久未用先淘汰），重启后已缓存的提示词无需加载编码器。投影和动作生成服务只学过英文描述，所以 MLX 编码器（进程内或独立服务）和 llama.cpp 编码器先由同一个已加载的 Qwen3 把含中文的提示词译成一句英文再编码；`--text-encoder torch` 和 Kimodo 后端按原文编码。缓存仍按原文存；每条新的中文提示词因此多约 0.4–1.3 秒。`GET /v1/health` 的 `text_encoder: {kind, loaded, cache_size}` 报告文本编码方式、编码器是否在内存中和缓存条数。`POST /v1/warm`（空请求体即可）立即回 202（无响应体），在后台线程加载已释放的编码器并重置空闲计时；当前角色的有效动作驱动为 generated、`motion_generation` 插件开启且配置了服务地址时，agentd 在每个聊天轮次（用户发言或她主动开口）调用语言模型之前请求一次（60 秒内至多一次，必要时先拉起本机服务），使编码器与模型写回复的 2-3 秒同时加载；冷加载约 7-9 秒，长于回复，所以释放后的第一个新提示词仍可能赶不上 4 秒预算，那一句由分句意图驱动的游戏手势代替。HTTP 客户端验证骨架顺序、关节集合和归档大小，重定向器进一步检查数组形状和数值。外部模型收到提示词和动作约束；窗沿定位、Windows/macOS 窗口 ID、可见范围、输入时机和最终接触约束均留在本机。自由攀窗的执行路径可以独立于外部服务运行。外部生成的窗顶坐姿循环必须在目标骨架上通过持续坐姿检查，双腿至少 80% 的帧满足坐姿阈值，否则由角色自己的坐姿接续。

## 二次元角色的动作校准

用角色自己的自然站姿建立姿势基准，在此基础上分开调整时序、躯干与末端。重定向后的二次元风格后处理在保留承重脚锁定、扶边手腕与坐姿落座的前提下，对站姿/步行腿距、直立姿态头颈前倾以及非接触上肢曲线进行校正与轻度平滑（`characters/agentic_complex_build/style_retarget.py`）。悬空的手臂可以强调动作幅度和节拍，扶边的手腕、承重脚和坐下时的骨盆则按目标角色和真实窗沿求解。先保留脚和手的接触区间，再调整肩颈停顿、上身轮廓、回望与收势，最后在当前帧重校验骨长与碰撞。以攀窗、撑起落座、轻推收势分别建立样本，覆盖左右边缘、短臂和长袖角色。

生成阶段可用 Kimodo 的稀疏根轨迹和末端关键帧起稿，生成后需在目标骨架上核验接触。论文中的接触重定向说明应在目标角色上重新求解，以保留手脚支撑并减少穿模。STyMo 的少样本风格迁移和 Disney 的 Cartoon Motion Model 可作为离线对照，比较节奏、夸张幅度和角色一致性。[Kimodo 技术报告和文档](https://research.nvidia.com/labs/sil/projects/kimodo/) · [Contact-Aware Retargeting](https://openaccess.thecvf.com/content/ICCV2021/html/Villegas_Contact-Aware_Retargeting_of_Skinned_Motion_ICCV_2021_paper.html) · [STyMo](https://arxiv.org/abs/2609.04500) · [Cartoon Motion Model](https://studios.disneyresearch.com/2026/11/16/cartoon-motion-model/)

评估一段动作时先判断动作是否发生，例如确实坐下。通过后再报告目标骨架的接触期掌心误差 P95、承重脚滑动、骨盆落座偏差、穿模帧比例。风格评价按角色记录头肩时序与停顿、手势轮廓，以及裸眼播放时的辨识度。测试样本按动作和角色留出，训练损失及源骨架的误差单独记录。
