# 角色包工具与动作生成

[English](characters.en.md) · [文档索引](../README.md)

角色库和角色包的格式由 `agent/agentd/character_library.py` 校验。

## 构建工具

`characters/build.py` 是角色包构建工具的统一入口：`python3 -I characters/build.py <tool> [args...]` 运行 `characters/agentic_complex_build/<tool>.py`。外部动作由 App 导入，见[导入外部动作](../guides/motion-import.md)。

## 角色库

仓库里没有角色，也没有角色库。角色包在运行时导入本机的角色库。不带 `--character-catalog` 启动、也没设 `AGENTD_DEV_CATALOG` 的 agentd 没有角色库，启动后没有角色，和空角色库一样。

## 原生包打包

`characters/packaging/pack_v2.py convert` 把构建工具写出的包目录转成角色包文件（每个角色一个 `.acchar`：不压缩的 zip，条目名可读）；`characters/packaging/native_bundle.py` 在转换前校验这个目录、删掉没有用到的文件，也校验解开的包。两者都不启动 Metal、不联网、不启动宿主。

在 `characters/` 目录下运行：

```sh
python3 packaging/native_bundle.py verify DIRECTORY
```

- 包根的 `bundle.json` 用 `{"file": ...}`（从包根起的条目名）指向角色的文档（`presentation`、`actor_archive`、`source`、`library`、`graph`、`lighting`，可选 `library_ssaa1` 和 `vulkan_frame`），并写明包的格式 `format` 和一开始播的动作 `default_clip`。`format` 必须等于 `package_format.VERSION`，否则 agentd 报 `package_of_another_version`，两端渲染器不加载；包里任何文件的写法变了就把 `VERSION` 加 1。外观只写在表现文档里，一开始用其中第一个。表现文档 `presentation.json` 在包根，它的行（`render`、`animation.palette_contract`、`animation.data`、`interaction.data`）也写条目名（如 `animation/actions.json`）：读者按条目名打开，检查它的 JSON 和字段；加载包时不算哈希。文档之间不用 SHA-256 互相绑定（frame graph 不带 `manifest_sha256`，表现文档不带 source 身份）；文档按名字查找而找不到时报错，错误里写明文档和名字。
- 动作 clip 的文件是 `actor/clips/<动作名>.{json,keys}`，表情 clip 是 `animation/facial-clips/<timeline>.<name>.json`（没有 timeline 时 `<name>.json`）。名字必须匹配 `^[A-Za-z0-9_.-]{1,120}$`，同一目录里不分大小写不重名，也不能是 Windows 的设备名（如 `con`）；写入时不满足就报 `unsafe_clip_name` 或 `clip_name_collision`。
- `verify` 和 `prune` 接受解开的包。有打包文件没有任何运行时文档引用到时，`verify` 报错；导入报告 `provenance/*.json`（服装、VMD、动作导入）按名字被读取，算作引用到。它还检查第一个外观下默认动作完全备好。改包的工具在重新打包之前调用 `prune`：它删掉没有运行时文档引用到的文件和因此变空的目录。
- `python3 -m agentic_complex_build.garments <解开的包> [--appearance 名字] [--confirmed-adult]`（在 `characters/` 下运行）找出手臂或腿穿过的衣物，写出可选的 `interaction/garments.json` 和 `interaction/garments.bin`（布料粒子、材质、每级细节的绑定）；每件的 `kind` 是材质名或开关名说出的种类（袜子、鞋、手套、袖子、外套），说不出就是 null，agentd 靠它叫得出是哪件；每个外观另有一份 `body`：她头以下的皮肤减成最多 2500 个三角形的网，四根手指合成一只手套形，只用来挡布料，从不画出来；模型在衣服底下没有皮肤的地方留着开口，并在三角形的 `flags` 里标出来；袜子的材质名没写明面料或写明是针织时，用面料 `sock`：布网更细（约 1.2 厘米一格，最多 900 个粒子），`garments.json` 里它的 `tight` 是横向的线比腿围短多少，只给贴身的衣物写；包里有 `interaction/mod-settings.json` 时，还在里面给每件衣物加一个 `category` 为 `pull` 的设置（0 能拖，1 不能拖；同一个开关画的共用一个，`of` 是那个开关；没有开关的用 `place` 写明在哪只手臂或哪条腿上），衣物的 `pull` 记下它的 id。能不能拖由用户定。不改别的文件。拿走后底下没有缺口、躯干和大腿原本盖住的皮肤也不露出来的衣物标为 `off`（能脱下）；会露出躯干皮肤的不写数据；其余标为 `pull`（只能拉）。导入的模型自带开关（`interaction/mod-settings.json`）时，只在开关的一档里画、又有手臂或腿穿过的布料就是一件衣物，`switch` 记下设置的 id 和穿着时的值。有开关就标为 `off`，不查底下有没有缺口；只有另一档会露出躯干皮肤的不写数据。几个零件合起来才绕手脚一圈的（腿环、手环、由许多小件拼成的鞋）也算一件，按硬的算。衣物里和别的布缝不上的零件，像链子一样整块跟着最近的布走。两档都画着同一处布料的开关（平足、高跟）只换形状，不算衣物的开关，几种形状绑在同一块布上；零件全都另有更小的开关的（全部脱掉）也不算。开关的名字是内衣、泳衣的不做。鞋的 `ground` 是鞋底最低处到脚下最低处的高度（米）：两只都脱掉后，角色按它降低，光脚站在地上。导入的模型要带 `--confirmed-adult`（用户确认是成年角色）才写；借的角色（`character.json` 的 `origin.base`）在 `garments/rules.json` 的 `young` 名单里的，确认了也不做，重做时把旧的衣物数据和设置去掉；头以下认不出皮肤的不写。没有开关的布料看作者给材质起的名字（`garments/rules.json` 的 `garmentNames`：鞋、手套、袖子、外套、袜子）：名字说明了是什么、又有手臂或腿穿过的，自己就是一件，不和旁边别的布料缝在一起；名字写明是内衣、泳衣的不做。不借角色导入的模型名字从包里读；借角色导入的只有导入时知道，单独运行时不看名字。导入模型时打开「启用衣装互动」（`model_tool.py` 的 `--garments`，选择记在 `imports.json`，重做沿用），封包前就跑这一步；没做出来时在 `left_out` 里写一行 `garments`，导入照常完成。没有文档指名这两个文件，`package_files` 按名字保留它们。
- 角色包里没有场景。角色页背后的房间（墙、地、线框、她的影子和脚下暗影）全由渲染器画，资源编在渲染器程序里，导入的 PMX、VRM、FBX、glTF 模型也站在同一间里。包里只有两样给它用：`lighting/spheres.json` 的 `capsules`（脚下暗影按它们算）和可选的 `interaction/side-view.tex`（墙上她的侧脸图，由 `presentation.json` 的 `interaction.side_view` 指名）。旧包里以 `stage/` 开头的条目名指渲染器自带的文件，照样能加载，但不画。
- `vulkan_frame` 是 Windows 渲染器的帧表 `vulkan/frame.bin`（magic `EFWVKP01`，程序是游戏原版 SPIR-V，格式和渲染状态记 Vulkan 的值），放在包里，`vulkan/` 下的其余数据（`materials`、`shaders` 等）按名字存放，程序按名字指向，不以 SHA-256 为键；格式定义在 `characters/packaging/package_format.py`。有它时，`verify` 要求帧表的 magic 和版本是 `package_format.MAGIC`、`VERSION`，表头记的长度与文件相符、各表都在文件内，每条 blob 记录的名字通过 `blob_name_ok` 并指向包里的一个文件。blob 记录只有名字和大小，没有 SHA-256；大小由 Windows 渲染器加载时检查。

## 动作生成服务

`motion/` 提供 NVIDIA ARDY（默认，`ARDY-SOMA-RP-30FPS-KimodoRep-Horizon60`）、Kimodo 和腾讯 HY-Motion 1.0 的参考实现，按文字描述生成 SOMA-30 动作。agentd 的「动作生成」功能可接入兼容服务。[外接动作生成接口](motion-provider.md)

`services.motion` 默认是 `app`：agentd（`agent/agentd/motion/installed.py`）用组件 `service.motion` 里的 Python 和模型，运行 app 自带的 `motion/server.py`（在 agentd 组件的 `payload/services/motion`），后端是「动作模型」里选的那个，默认 ARDY。它在用到时启动，5 分钟没用到或她被隐藏时停下，监听一个空闲的本机端口，每次启动换一个令牌。组件没装，或已装的版本低于 `installed.py` 的 `OLDEST` 时，原因是 `no_service`，启动失败是 `ensure_failed`。它的输出在状态目录的 `motion-run/logs/server.out`，「删除所有本地数据」会删掉。

| 文件 | 内容 |
|---|---|
| `server.py` | HTTP 服务：`GET /v1/health`、`GET /v1/skeleton`、`POST /v1/generate`、`POST /v1/warm`，每个请求都要带 `Authorization: Bearer <token>`；默认 `--backend ardy`（自回归扩散），也支持 `kimodo`、`both`、`hymotion` 和 `hymotion-lite` |
| `backend_ardy.py` | ARDY 的加载和生成 |
| `backend_both.py` | `--backend both`：ARDY 与 Kimodo 在同一服务里共用一个文本编码器，原地动作和连续几个动作由 Kimodo 生成，走向某处的单个动作和路线由 ARDY 生成 |
| `text_encoder_multilingual.py` | 文本编码器（torch，MPS 或 CUDA）：直接读中文、日文和英文，给出 4096 维向量，并判断中文、日文描述的动作是否走动、是否转身 |
| `acts.py` | 从英文描述的用词判断动作是否走动、是否转身 |
| `text_encoder.py` | 文本编码器的按需加载、空闲释放，和最近提示词的结果 |
| `backend_kimodo.py` | Kimodo 的加载和生成 |
| `backend_common.py` | ARDY 和 Kimodo 两个后端共用的部分 |
| `hymotion.py`、`backend_hymotion.py` | HY-Motion 1.0 和 Lite 的网络与两个文本编码器；把它的 22 个关节转成 SOMA-30。不接受路线约束 |
| `bench.py` | 验收基准 |
| `lora/train.py` | Kimodo LoRA 微调，结果由 `server.py --backend kimodo --lora` 合入 |

起服务（Kimodo；ARDY 用 `motion/run_mac.sh` 或 `motion/run_windows.bat`）：

```sh
python3 -I -u motion/server.py --backend kimodo --text-model <文本编码器目录> --token-file <token> --host 127.0.0.1 --port 48830 --device mps
```

Kimodo 需要的环境变量见 `motion/backend_kimodo.py` 开头；`server.py` 的参数见 `--help`。

Apple Silicon Mac 上用 Python 3.12 运行一次 `motion/setup_mac.py <部署目录>`：它建 `<部署目录>/venv`，装带 hash 的 `motion/requirements-mac.lock` 和 ARDY（与 `setup_windows.py` 同一提交），把 ARDY 权重和文本编码器 Multilingual-kimodo 放到 `<部署目录>/models`，最后打印 `motion/run_mac.sh` 的本机命令。Windows 用 `motion/setup_windows.py`，见[外接动作生成接口](motion-provider.md)。

## 视频动捕服务（可选扩展）

`mocap/` 是视频动作捕捉服务，插件 `motion_capture` 默认关闭。`services.mocap` 默认是 `app`：agentd（`agent/agentd/mocap/installed.py`）用组件 `service.mocap` 里的 Python 和模型，运行 app 自带的 `mocap/server.py`（在 agentd 组件的 `payload/services/mocap`）。它在第一次用到时启动，边监听边加载模型，最后一次用完 5 分钟后停下，监听一个空闲的本机端口。组件装好后也启动一次：系统要为新装的模型编译一遍，Mac 上约半分钟。组件没装时原因是 `no_service`。也可以像 `tts` 与 `motion` 一样改成直连地址或本机命令，连自己部署的服务。「角色 › 动捕」支持实时屏幕/窗口共享跟跳与本地视频。

| 文件 | 内容 |
|---|---|
| `server.py` | HTTP 服务：`GET /v1/health`、`POST /v1/analyze`（整段视频/URL 分析）、`GET /v1/stream`（WebSocket，实时逐帧推理）；带 `--token-file` 启动时均校验 `Authorization: Bearer <token>`，不带则不校验 |
| `backend_instant.py` | 单帧与整段 InstantHMR（CoreML/CUDA/CPU）身体与手指 + MediaPipe 面部表情 |
| `fit.py` | 每张画面和它的镜像各估一次姿态，两次错得不一样，合起来更准；关节的二维位置说不清的角度（手脚离镜头多远），再按前几张画面的走势定，所以抖得少。两次把身体的朝向认反时，用跟前一张接得上的那次 |
| `ground.py` | 把姿态立到水平地面上：去掉镜头的倾斜，判断哪只脚撑着身体（镜头跟着人走时，地面比远处的背景退得快，这个差从站着的脚量出来，再减掉），腿没拍到时换成站姿，她站在原地，身体转过去时两只脚轮流挪过去，落后越多挪得越快 |
| `smoothing.py` | 用前后的画面稳定同一个人的姿态：手脚或整个身体只在一张画面里跑开的不算；一条腿突然跑到另一条腿原来的位置附近，就当成左右腿认反，两条腿停在原处，最多 0.35 秒，刚看到人时认反的马上改过来；踢腿、侧手翻这样真的快腿照样走；手脚在画面里突然换了地方，按每秒最多 20 弧度转过去，不一下子跳过去；整个人突然转向先不信，接连几张画面方向一致、满 0.12 秒（录好的视频 0.3 秒）才信，信了就转过去，不一下子翻过去 |
| `sequence.py` | `analyze` 返回的 npz 格式 `endfield-mocap-sequence/v1`；`cuts` 是切镜头或换人的那些帧 |
| `backdrop.py` | 背景从上一帧到这一帧怎么移动，也就是镜头做了什么；用来分清哪只脚在动 |
| `face_mapper.py` | 混合表情与视线到语义通道（视线、眨眼、元音、情绪）的映射；agentd 的重定向再按角色的 `original-face-controls.json` 映射到原生控制量 |

实时跟跳走两段 WebSocket：外壳到 agentd 的 `GET /mocap/live/stream`，agentd 到动捕服务的 `GET /v1/stream`。两段的二进制消息相同：5 个 8 字节小端浮点数加 JPEG，依次是距上一帧的秒数，和这张图在整个窗口里的左、上、右、下（占整个窗口的比例）；agentd 用文本消息告诉服务要不要认脸，对之后的画面生效。手指和表情这两项存在 agentd 的动捕设置里，跟跳中改了，从下一帧起生效。画面里没有脸时姿态里没有 `face`：0.5 秒以内她保持原来的表情，再久就慢慢淡掉，回到自己的表情和眨眼。服务在一帧里找到人，就先答出下一帧要取的区域，agentd 随即向外壳要下一帧；这一帧的姿态和它到当前角色的适配在后面接着算。四步因此同时进行，每步最多有一帧，没有画面排队：服务找人、跑姿态网络、算出姿态，agentd 适配到角色。一张画面的姿态等晚它 25 毫秒以上的那张也算出来才发（每秒 30 张时是下一张，60 张时是下两张），这样分得清抖动和真的动作；画面静止、人不见了或换了人，或者服务结束这条流时，不等下一张。录好的视频前后都看得到，用同一套平滑。应答里的 `timing_ms` 是每一步的毫秒数。`dt` 是离上一个姿态的秒数，服务和适配里的平滑都按它算，画面快慢不同时手感一样。应答里还有每个关节在画面里的位置和它有没有拍到，外壳把它和同一张画面一起给页面，画出骨架。她的身体归不归视频，只由 agentd 判断：有了姿态就归视频，1 秒没有就还给她（`mocap/service.py` 的 `settle`）。每次变化它发一条 `{"held": true}` 或 `{"held": false}`，服务不应答时也发；外壳照它让点击穿过她、收起她身边的东西，跟跳结束时一律放开。外壳等窗口有新画面才取，直接读采集轨道，不经过 `<video>`。每秒 24 或 25 张的视频在 60 赫兹的屏幕上一张长一张短，外壳认出来后，按视频原来均匀的节奏给画面时间。

外壳把姿态交给渲染端时带上那张画面的时间。渲染端按画面的时间播放，不按姿态到达的时间：她落后画面多少，跟着姿态平均多晚才到慢慢调；一帧里到了几个姿态也都走到。所以姿态早到晚到，她的动作快慢不变。姿态被卡住、她比该落后的多落后 0.2 秒以上时，她用两倍速追上。身体、位移、手指和表情都在同一条消息里，时间一致。下一个姿态没到时，她顺着刚才的动作再走一点，在一张画面的时间里慢慢停住；它到了，她就从那里接着过去，不跳回来。0.8 秒没有新的就回到自己的动作。两张画面隔了 0.2 秒以上，时间倒退（换了视频），或画面里换了人（姿态里带 `new_person`），她从当时的样子用约 0.3 秒过到新姿态，不再走完旧的；换人时站在原地，不回到开始的地方。开始跟和停下来用 0.25 秒，和她自己片段之间的过渡一样长。

服务把最近几次整窗画面里变过的地方叠在一起，填满一个矩形的就是视频，相机参数按这一块算；网页上视频以外的人不算，网页偶尔整页重画一次也不算。只有人在动、背景一点不变时看不出边界，沿用原来的，没有就按整个窗口算。它跟住视频里动得最多的一个人。检测器约每 80 毫秒看一次，两次之间人的框跟着上一帧的关节走；人离开了框、跟丢、画面切换或换了区域时马上再看。每次应答给出下一帧要取的区域：人的周围，这样人在图里更大；找到视频以前每 0.2 秒取一次整窗，找到后每 2 秒一次，看它有没有移动；窗口里变的地方比认得的视频大时，又回到每 0.2 秒一次。看不到人时不给姿态，她保持片刻后回到自己的动作；这个人离开 0.5 秒以上、镜头切换后不在画面里，或者整窗比较时别人的动作一直是他的 4 倍以上、满 2 秒，才换人。连接关闭即结束，服务随之丢掉这条流的跟踪状态。主窗口最小化不会结束跟跳，关闭会；开始跳舞或开牌桌也会。

人在画面里的位置和大小不带动她：镜头平移、推拉、变焦和人走动在画面里分不开。她只靠脚移动：撑着身体的脚留在落下的地方，髋部从它上面过去，所以画面里的人真的迈步，她才走，而且离开始的地方不超过半米左右。脚留在落下的地方，但离那个人的姿势给出的位置最多 3 厘米，再远就跟着走，所以着地判错时也不会把腿拉长。抬起的脚从落下的地方接着照那个人的动作走，不再往回拉；离地 2.5 厘米以上还算着地的，只往下拉 2.5 厘米。髋部的位置在 0.1 秒里平滑，动得越快平滑越少，所以猛地停下时不会冲过头；那个人的膝盖弯着而她的要被拉直时，髋先往下让，最多 2 厘米。她身上最低的部位贴着地面：脚底、手、膝、肘、躯干或头，所以坐、跪、躺、倒立也贴地；跳起来有多高只有很粗的数，所以那时她不离地，只收腿。录好的视频切镜头或换了人时，她用 0.3 秒从当时的样子接过去；每个镜头单独算身材、位置和着地，都从她开始的地方算起，一个镜头里的人不影响另一个；她走的路会减掉，地面在脚下退得比每秒 0.4 米快时，脚跟着地面走，否则钉在落下的地方。适配（`characters/agentic_complex_build/mocap_retarget.py`）按角色站立时的姿势算头、胸、髋和脚的转动；那个人的手挨着头、躯干、膝盖或另一只手时，她的手也放到自己身上的同一处（她的手臂和肩膀长短不同）；手不进身体，也不进地面；再用和生成动作相同的最后几步：肘和膝只绕自己的轴弯，前臂分担手腕的扭转，辅助骨随后重算。

从视频提取的动作直接进她的动作库（来源 `capture`，标题是视频文件名），播放、收藏、放进动作表和删除与生成的动作走同样的路由；没收藏的按「最近」的上限淘汰。收藏后空闲时也会用；对话里她不知道有这些动作，因为标题只是文件名。

起服务：

```sh
python3 -I -u mocap/server.py --host 127.0.0.1 --port 48840
```

Apple 芯片的 Mac 用 Python 3.12 运行一次 `mocap/setup_mac.py <部署目录>`，Windows（NVIDIA 显卡，驱动 580 或更新）运行 `mocap/setup_windows.py <部署目录>`。两者做同样的事：先列出要下载什么、占多少空间并问是否继续（`--yes` 不问）；建 `<部署目录>/venv`，按 hash 装 `mocap/requirements-instant-mac.lock` 或 `requirements-windows.lock`；下载固定提交的 InstantHMR 代码到 `<部署目录>/InstantHMR`，下载四个模型到 `<部署目录>/weights`（发布方给了 sha256 的就校验）；最后加载一次模型，没跑在 Core ML 或 CUDA 上就报错。Mac 上 Core ML 在这一步编译模型，要一分钟以上，不留到第一次跟跳。再次运行保留已有的文件，最后打印本机命令，填进设置的「命令」一栏。

Windows 的锁与 Mac 是同一组直接依赖，不含 Core ML；torch 来自 PyTorch 官方的 CUDA 13.2 索引，`onnxruntime` 换成同为 CUDA 13 的 `onnxruntime-gpu`。`mocap/run_windows.bat <python> <权重目录> <端口> [server.py 选项]` 以 `--device cuda` 运行 `server.py`；Mac 的命令直接运行 `server.py`。要校验令牌时在命令末尾加 `--token-file <令牌文件>`，设置里填同一个令牌。锁的生成命令写在各个 `requirements-*.in` 开头。

手指用 InstantHMR 给出的 MHR-70 手指点。关闭手指识别后，视频和实时跟跳都保留手腕动作，手指回到自然姿势。

## 测试

角色工具测试使用已装好 NumPy 的 agentd 环境。

```sh
cd characters/Tests/Python && ../../../agent/.venv/bin/python -I -m unittest discover -s . -p 'test_*.py'
```

动作生成服务的测试：

```sh
cd motion && python3 -I -m unittest discover -s tests
```
