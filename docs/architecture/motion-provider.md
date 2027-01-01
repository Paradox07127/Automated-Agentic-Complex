# 外接动作生成服务

[English](motion-provider.en.md) · [文档索引](../README.md)

在「功能 › 动作生成」配置地址和令牌，支持直连或本机命令。「测试连接」（`POST /motion/test`）依次检查服务健康、格式声明和骨架，再以固定种子生成一段 2 秒动作并为当前角色重定向，返回生成与重定向的耗时，或失败原因码；整次测试受 30 秒试播预算约束，可使用页面上尚未保存的令牌。「角色 › 动作」中的生成试播会走完整路径，包括生成、重定向和播放。ARDY（`ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60`，默认）和 Kimodo 是这个接口的参考实现，其他模型可用适配器输出相同格式。替换地址或骨架版本后重启后台服务，使骨架与角色校准缓存一起更新。

角色的动作库在后台状态目录 `motion-tried/<角色 id>/`，每段动作一个子目录（`meta.json`、`keys.bin`，有走位的另有 `tracks.json`），`index.json` 每段一行：`id, prompt, key, model, source, length_s, checks, created, played, plays, kept, path, rig`（`path` 是走位路径的凸包顶点，用来判断能否在舞台内走开，不走位为 `null`；`rig` 是生成时骨架各节点路径按顺序的哈希；`model` 是生成它的 `motion_model`）；`rig` 与当前角色包不同的动作仍列出，但只能删除；旧布局每个包版本一个目录，第一次读取时并入这里，其中不是当前安装版本的动作 `rig` 为 `null`；`plays`、`played` 只在渲染器回执 `running` 时计数，Spatial 接收或渲染器拒绝都不算。来源有两种：「角色 › 动作」试播（`try`，与对话一样生成，首尾不固定姿势，由渲染器混合进出；没通过的质量检查记在 `checks`，这样的一段只能在动作库里手动播放，对话复用和空闲动作都不选；辅助骨超出角色自己动作里的范围或有骨头一帧转过 60° 的一段重做后（见[走位与重做](#走位与重做)）仍不过就报「生成的动作无法适配当前角色的骨骼」，不入库），对话中 `[motion:...]` 生成并被 Spatial 接收的动作和它的后台变体（`chat`）；不写入记忆的轮次（如插件动作发起的）不入库。`key` 是提示词的归一化：小写、去标点、合并空白、去掉开头的 `a person ` / `she ` / `her `；多段动作的 `key` 由每段的归一化加秒数组成（`waves|2 > bows|5`），段落相同而秒数不同是两条。未收藏的只留最近生成的 10 段：每次写索引（入库、取消收藏、播放计数）和本进程第一次读某个角色的动作库时删除最早生成的，刚交给宿主不到 6 秒的那段除外，宿主还要取它的文件；收藏的不占这 10 段，最多 200 段，满了拒绝再收藏。`index.json` 读不了，或其中有一行缺少上述任一字段（`path`、`rig`、`model` 除外）时，动作库读作空：其中的动作不再列出、复用或播放；文件修好之前不写入任何改动，新动作不入库，原索引和动作目录保持原样。

对话中的标记与角色动作表里某个动作的短语或名字完全一致（大小写、空白和句末标点不计）时播放那个动作，用户关掉的不播；系统提示里除了短语，还列出没有短语的动作和用户起过名的动作的名字。其余标记描述一个动作：提示她不管说哪种语言都用英文写，因为动作模型读英文最准（ARDY 读「转一圈」只转半圈）；转一整圈至少写 3 秒，更短多半转不满。先查库：同一 `key` 有当前动作模型生成的或已收藏的、通过质量检查、且从她现在的位置走得开的库存时直接把其中最久未播的那段交给 Spatial，不调动作生成服务，trace `motion.published` 带 `cached: true`；该 `key` 不足 3 段、没有动作在生成、插件开启、服务有地址且上次就绪时，后台再生成一段新种子的变体入库但不播放。`agent/agentd/motion/acts.json` 列出在服务上试过、做得出的动作：生成驱动角色的系统提示在她自己的游戏动作之外给出它们，并说明模型仍可自己写。标记的原词直接发给服务，不翻译、不换说法；只有英文写成以 `A person` 开头、句号结尾的句子（已以 `a person`、`the girl` 这类主语开头的不加），中文和日文原样发送。生成驱动的每轮尾部（不在系统提示里）列出库中最多 12 条通过质量检查的提示词，收藏优先、再按播放次数，让模型意思相同时照抄原词；最近几轮做过的动作，和每次都没通过质量检查的动作，不在这份列表里，提示词还要求这次换一个；没赶上或 Spatial 没接收的动作可以马上再写。

一个标记可以写最多 3 段先后做的动作：`[motion:stretches her arms up|2 > waves with her right hand|2]`，每段 1–6 秒，合计不超过 10 秒，超出的部分缩短或去掉；没写秒数的一段按 3 秒做。各段用 `segments` 一次发给服务，得到一段连续的动作，作为一段播放和入库；库、trace 和界面显示的提示词是 `stretches her arms up > waves with her right hand`。只有一段时才与动作表比对。标记只用来做动作，换位置只有 `avatar_move`。

应用内置的服务用哪个动作模型由 config.json 的 `motion_model` 决定（`ardy`、`hymotion-lite`、`hymotion`）；改了以后 agentd 停下服务，下次用到时以新模型启动。后两个的权重是单独的组件，没装时服务不启动，请求以 `no_service` 结束。

应用内置的服务在聊天轮次开始、试做动作或「测试连接」时启动，连续 5 分钟（`components/service.py` 的 `IDLE_S`）没人用就退出，模型占的内存随之释放。角色隐藏、关掉 `motion_realtime` 时它立即退出，还在启动也一样；用户试做的动作或「测试连接」在等它时除外，正在做一段动作时也除外，角色隐藏后，她自己的那一段一结束它就退出，用户试做的则再等满 5 分钟；关掉 `motion_generation` 时一律退出。角色自己走动时服务没在运行就不启动它，用角色自己的动作。

用户选的生成参数是 config.json 的 `motion_steps`、`motion_text_weight`、`motion_path_weight`，空字符串或没有就用服务的默认值；对话实时动作生成的开关是 `motion_realtime`。agentd 收到 `POST /settings/changed` 就读到新值，发送时把参数夹到服务声明的范围内。`GET /motion/settings` 返回令牌的状态和 `ranges`，即服务最近一次 health 声明的 `parameters`，服务答复过才有；还没答复过时会去问一次，应用内置的服务只在运行时才问。`PUT /motion/settings` 只存令牌。

### 走位与重做

标记生成的动作里，两脚若离开起点或转动超过阈值（挥手时上身转过去、脚没动的不算，站着的脚被模型慢慢带偏的也不算），重定向器另出一份 tracks（`GET /motions/<id>/tracks`）：`path` 是每帧相对起点的 `[x, z]`（米，+x 为她的右手侧，+z 为她的正前方），`yaw` 是每帧相对起始朝向的角度（度，正值朝她的右侧），两者都停在动作结束时着地的脚所在的位置和朝向，抬着的脚不算，结束时人在空中就按髋部算；`meta.json`、`keys.bin` 中的姿势不含这段位移和转向。perform 的 `motion` 此时带 `travels: true`，渲染器按 tracks 移动她；原地动作没有 tracks，也没有 `travels`。

能走到哪里由渲染器在 `body_state` 中报告的舞台决定（`agent/agentd/motion/stage.py`）：路径的每一点都要在可站的深度和该深度的可见宽度之内。对话、试播和后台变体生成后都检查质量，不合格就在时间预算内重做，连第一次最多生成 3 次：

- 出界：服务声明不能照路线走（`root: false`）时换种子；否则用同样的提示词和种子，加沿途的 `root` 约束（起点、每个整秒和终点）。路径取原路径缩短到最少 30% 后仍在舞台内的一条；提示词没有写明方向时还可以转向。找不到这样的路径就不再重做；加了约束仍出界则保留约束、换种子。渲染器没有报告舞台时，有走位的动作按出界处理，不重做。
- 结束时骨盆低于站姿的 85%：在末尾加一段 2 秒的「站直」；合计会超过 10 秒、段数会超过服务声明的 `segments`，或已经加过时，改换种子。时间不够重做，或重做后仍然低，照样播放，由渲染器混合回站姿。
- 其他不合格：换种子。

3 次都不合格，或剩余时间不够再生成一次时，对话不做这个动作，也不拿别的动作顶替；她照常说话，说话时的手势不受影响。

空闲动作（`agent/agentd/motion/performer.py` 的 `play_favourite`）：Director 的「坐不住」一次性动作（`fidget`，不含 `yawn` 和 `react`）出现时，若插件 `motion_generation` 或 `motion_capture` 开启，库中有通过质量检查、从她现在的位置走得开的已收藏动作，并且她身上没有 agentd 的行走、坐、扶边或演出，则以 0.5 的概率改播其中最久未播的一段：与「播放」接口同一路径，触发来源为 `tick`，Spatial 把它当作她自己的行为，说话时和离场时不接收，用户或回复要求的演出可以替换它；Spatial 未接收时照常播放角色包的小动作；渲染器拒绝时 Director 不等它，收到拒绝回执后的下一次轮询补播角色包的小动作。

接口（插件 `motion_generation`）：`GET /motions/library` 返回当前角色的 `{"motions": [{id, prompt, title, source, length_s, created, plays, kept, playable, travels, action, checks}], "recent_limit": 10}`（`playable`：生成时的骨架就是她现在的骨架；`travels`：会走动或转身；`action`：它在动作表里的动作 id，不在表里为 null；`checks`：没过的质量检查，空为正常），动作按创建时间倒序，`recent_limit` 是未收藏动作的上限，在动作表里的不占；`PUT /motions/library/<id>` 以 `{"kept": bool, "title": str}`（可只给一项）收藏、取消或改名，返回该行，未知 id 为 404，收藏已满为 409 `{"error": "library_full"}`；`DELETE /motions/library/<id>` 从磁盘删除，返回 204；`POST /motions/library/<id>/play` 以用户触发的 perform 交给 Spatial，返回 `{"accepted": bool, "reason"?}`：从她站的位置走不下时为 `false` 带 `no_room`，Spatial 拒绝时为 `false` 带其原因；接收后最多等 1 秒渲染器的第一条回执，`rejected` 为 `false` 带回执的原因，`prepared`、`running` 或 1 秒内没有回执为 `true`。`POST /motions/library/<id>/table`（只由外壳调用）把这段动作加入当前角色的动作表：agentd 把 `meta.json` 和 `keys.bin` 写成一个 `generated` 格式文件（见[导入外部动作](../guides/motion-import.md)），以自己的解释器参数运行 `motion_tool.py import`，成功返回它的导入结果，失败为 409 `{"error": <原因>, "detail"}`（同一段再次加入为 `already_imported`），未知 id 为 404；外壳在切换锁内调用它，之后让渲染器原地重新载入她的包（`set_character` 带 `reload`），动作表和编排即可看到这段动作。表里的片段在原地；`travels` 的动作被编排抽中、在对话里点名或在动作库里以原速播放一遍时，由库内动作带着路线播放，走不下时不抽、不播。外壳改名或删除表里的 `generated_…` 动作时，库内那一段一起改、一起删。重启后 `GET /motions/<id>/meta|keys|tracks` 仍可取到当前角色的库内动作，升级角色包后也一样；卸载角色时，只有选择同时删除其记忆和状态，才删除该角色的整个目录。宿主请求的动作和不写入记忆的轮次的实时动作只在内存中保留，内存中共留最近 16 段。

## HTTP 接口

服务接受 `Authorization: Bearer <token>`，并返回标准 HTTP 状态。外部服务可用 `503` 报告繁忙。用户手动试播的生成预算是 30 秒；外壳在这条请求连续 300 秒没有收到数据时放弃。

| 请求 | 响应 |
| --- | --- |
| `GET /v1/health` | JSON，包含 `ok: true` 和 `format: "endfield-soma30-npz/v1"`，缺少 `format` 的服务不予接入。建议返回 `model`、`device`、`busy`。可选 `capabilities: {root, max_seconds, fps, segments}`：能不能照 `root` 约束的路线走（未声明按能）、一次请求最长的总秒数、帧率（须为 30）以及一次请求最多几段（未声明按 1 段）；超出声明的生成请求在本机直接拒绝，不发往服务。可选 `parameters: {steps, text_weight, path_weight}`，每项为 `{min, max, default}`：应用只发送这里声明的参数，并夹到范围内。 |
| `GET /v1/skeleton` | JSON，提供 SOMA-30 标准关节名 `names`、父节点索引 `parents`、中性关节位置 `neutral_joints`、`root_idx` 和 `foot_indices`。骨盆是根节点，父节点先于子节点，脚接触列与 `foot_indices` 顺序一致。建议使用 Kimodo 默认骨架表和中性姿势，让应用可用现有站姿校准参考。 |
| `POST /v1/generate` | JSON 请求带 `prompt`、`seconds`，或改带 `segments: [{prompt, seconds}, …]`（先后连续做的几段，合计不超过 `max_seconds`）；可选 `seed`、`steps`、`text_weight`、`path_weight`、`constraints`。成功返回 NumPy NPZ，坐标采用右手系、Y 轴向上、米，统一为 30 帧/秒。 |

`root` 约束是角色在地面上要走的路线，以下以走到斜前方并转向为例。

```json
{
  "prompt": "A person walks forward and stops.",
  "seconds": 3,
  "seed": 5,
  "constraints": {
    "root": [{"t": 0, "x": 0, "z": 0, "yaw": 0}, {"t": 3, "x": 0.8, "z": 1.6, "yaw": 0.46}]
  }
}
```

`t` 使用秒，从第一段开头算起；`yaw` 使用弧度，正值朝角色的左侧。`steps` 是扩散步数，`text_weight`、`path_weight` 是跟随提示词和跟随约束的强度；参考实现中 ARDY 默认 8 步、最多 4 段，Kimodo 默认 50 步、最多 4 段（两个模型都加载，即 `--backend both` 时，单个原地动作和没有路线约束的多段动作由 Kimodo 做，其余由 ARDY 做；设置里的步数是 ARDY 的，Kimodo 按约三倍的步数跑）。多段时每段重新生成，开头 5 帧跟住上一段的结尾再混合；走动之后的原地动作先停步再做。两个强度都是 0–5、默认 2。NPZ 使用一批结果，第一条是供应用播放的动作。

| 数组 | 形状 |
| --- | --- |
| `fps` | 整数标量，30 |
| `posed_joints` | `[1, frames, 30, 3]`，世界关节位置 |
| `global_rot_mats` | `[1, frames, 30, 3, 3]`，世界关节旋转 |
| `foot_contacts` | `[1, frames, 4]`，大于 0.5 表示接触；重定向器不读它，自己按脚的高度和速度判断哪只脚站着 |
| `smooth_root_pos` | `[1, frames, 3]`，平滑的根轨迹，走路使用 X/Z |

参考实现见 [motion/server.py](../../motion/server.py)。`--text-model` 是文本编码器 [Multilingual-kimodo](https://huggingface.co/Iridium-193/Multilingual-kimodo) 的目录：它直接读中文、日文和英文，不用先翻译，给出 ARDY 和 Kimodo 训练所用的 4096 维 LLM2Vec 空间里的向量。一个动作是否走动、是否转身，中文和日文由它判断，英文按用词判断（[motion/acts.py](../../motion/acts.py)）；`--backend both` 和多段动作按这个选模型、决定要不要先停步。它用 torch 跑在动作模型所在的显卡上：层按 fp16，词表留在内存里保持 8 位，只展开一句话用到的几行。在 Mac 上约多占 0.4 GB 内存，加载不到 1 秒，读一句约 5 毫秒。

Mac 先用 Python 3.12 运行一次 [motion/setup_mac.py](../../motion/setup_mac.py) `<部署目录>`，它建虚拟环境、下载 ARDY 和文本编码器，最后打印本机命令，可作为外壳的本机命令：[motion/run_mac.sh](../../motion/run_mac.sh) `<python> <模型目录> <令牌文件> <端口> [server.py 选项]`。加 `--kimodo` 会再装 Kimodo（1.1 GB），`run_mac.sh … --backend both` 就同时加载两个模型，多占约 1.5 GB 内存：站着做的单个动作和没有路线约束的连续几个动作由 Kimodo 生成，它在原地动作上更贴合描述；走路、转身的单个动作和带约束的动作由 ARDY 生成。

Windows（NVIDIA 显卡，驱动 580 或更新）先用 Python 3.12 运行一次 [motion/setup_windows.py](../../motion/setup_windows.py) `<部署目录>`：它在 `<部署目录>\venv` 建虚拟环境，按 hash 装 `motion/requirements-windows.lock`（含 PyTorch 官方的 CUDA 版 torch）和 ARDY，把 ARDY 权重和文本编码器下载到 `<部署目录>\models`；再次运行保留已下载的文件，失败时说明是哪一步、哪个地址，最后打印本机命令。设置中本机命令一栏填 `"<仓库>\motion\run_windows.bat" "<部署目录>\venv\Scripts\python.exe" "<部署目录>\models" "<令牌文件>" 48830`，路径带引号；令牌文件只写一行令牌，与设置中填的令牌相同。ARDY 约占 1.0 GB 显存。

`--backend hymotion` 和 `--backend hymotion-lite` 用腾讯的 HY-Motion 1.0 和 1.0 Lite（[motion/hymotion.py](../../motion/hymotion.py) 是它的网络和两个文本编码器，[motion/backend_hymotion.py](../../motion/backend_hymotion.py) 把它的 22 个关节转成 SOMA-30），`--hymotion` 是放它们文件的目录，不用 `--text-model`。它们读中文和英文；默认 50 步，跟随提示词的强度默认 5；一次请求的几段各自生成（同时算），后一段从前一段结束的位置和朝向开始，两段用 12 帧淡接；不接受 `constraints`，health 声明 `root: false`，也不声明 `path_weight`；手指不动。每一段都站在原地做时，着地的脚做完偏掉的朝向在整段动作里慢慢转回起始方向，结束时人在空中或脚高过髋部就不转；有一段走动、转身，或是没法判断的中文，就不动它。宿主请求的走路和转身都带路线，所以用这两个模型时由角色自己的动作来做。HY-Motion 的许可不适用于欧盟、英国和韩国，它的输出不能用来改进别的 AI 模型。

服务开始监听后先自己生成一秒没有提示词的动作，让显卡完成初始化；它不加载编码器，也不占请求的排队名额，这时到的请求排在它后面。

首次处理新提示词时加载编码器；带 `--warm` 启动时改为和动作模型同时加载（HY-Motion 不支持），agentd 只在 Windows 上这样启动自带的服务，与本机 Breeze 引擎并用时除外。连续 `--text-idle-s` 秒没有新提示词就会释放编码器（默认 900，0 为常驻），最近 256 条结果仍保留在内存中。参考实现的 `GET /v1/health` 返回 `ok`、`model`、`device`、`busy`、`lora`、`format`、`capabilities` 和 `parameters`。

`POST /v1/warm`（空请求体即可）立即回 202（无响应体），在后台线程加载已释放的编码器、让它先读一句，并重置空闲计时；当前角色的有效动作驱动为 generated、`motion_generation` 插件开启且配置了服务地址时，agentd 在每个聊天轮次（用户发言或她主动开口）调用语言模型之前请求一次，应用内置的服务没在运行时先启动它，使编码器与模型写回复的 2-3 秒同时加载，角色的重定向数据也在这时准备；Windows 上本机动作生成服务与本机 Breeze 引擎并用时不发这个请求；标记写出时服务还在启动，就在 4 秒预算内等它。赶不上预算的动作这一次不做，她照常说话；agentd 随后在后台把它做好存进动作库（同一句只排一次，最多排 4 句），下次同一句直接用。用户停下她、换角色、隐藏她或关掉这项功能时，排着的都丢掉，不写入记忆的轮次不排。HTTP 客户端验证骨架顺序、关节集合和归档大小，重定向器进一步检查数组形状和数值。外部模型收到提示词和走路、转身的 root 约束；窗口 ID、可见范围和输入时机均留在本机。坐窗口和扶窗边用角色自己的动作。

## 重定向到角色

角色自己的自然站姿是姿势基准（`characters/agentic_complex_build/style_retarget.py`）。躯干、手臂和动作的首尾照模型给出的样子，由渲染器混合进出；重定向只做这些：去掉模型整段悬在地面上的高度；一只脚站着时让它贴着地、绕脚上一点站住不滑，身子跟着两脚挪，腿够不到地就低一点；她的胯按待机姿势的高度算；动作开头和结尾的脚往待机时站的地方靠，最多 12 厘米；走路和转身时两脚分得太开就把着地的脚向中线收；直立时收回过度前倾的脖子，把甩得太快的手臂放慢到袖子布料跟得上的速度，把穿进躯干、头或大腿的手转出来。

