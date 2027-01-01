# 导入外部动作

[English](motion-import.en.md) · [文档索引](../README.md)

## 概述

App 用 `agent/agentd/motion_tool.py import` 把 BVH、glTF/GLB、VRMA、FBX 动作导入当前角色；VMD 是舞蹈，由 `agent/agentd/dance_tool.py` 收进所有角色共用的舞蹈库，不进角色包。角色动作的各种格式都走 `motion_import.pipeline.import_file`，结果是 `endfield-motion-import/v1`。

在 App 里，在「角色 › 动作」导入动作，或直接把 `.vmd`（进舞蹈库）、`.bvh` / `.vrma`（进当前角色动作）拖到桌面角色身上。

## 桌面窗口动作

角色自己走过普通窗口的左右竖边时会进到窗后一小段，重叠部分被前窗挡住，该处的鼠标交给前窗；再往里走她会自行退回。拖到或抬到她身上的窗口不会挡住她。抓起角色并放到窗口前可改变她所处的层次。「窗口互动」开着时（默认开），角色自由活动会尝试坐到正在遮挡她的窗口顶上：在原地淡出，再以坐姿在窗顶淡入，中间没有位移。角色包需要移动和窗沿坐姿配置，窗口需要露出的顶边，上方要容得下她。坐稳后她随窗移动，窗顶提供支撑，坐姿原配的家具道具会隐藏。她离开窗顶，或窗口关闭、最小化时，按重力落到地面。输入、拖动角色或切换窗口场景时让出这次机会。

它开着时，将角色拖到一扇普通窗口的露出侧边并松手，还可触发一次短推；她会先蓄力。macOS 需要辅助功能授权。窗口发生移动、身份改变或已经到达工作区边缘，助手会放弃过期的推窗操作。

制作角色专属表演时，可以共用躯干、头、上下臂和腿的标准骨骼槽位。保留每个角色自己的待机和坐姿，动作片段依次标记预备、接触、发力、停留和收势。用角色实际身高和臂展校验接触帧，再在短臂、长袖和带装备的角色上分别预览。原版有完整起、循环、收尾的动作适合制作专属版本。缺失的部分可用下面的离线导入流程，或从动作生成服务建立已审阅的候选库。窗口位置、遮挡和鼠标归属在运行时更新。

### 下落和落地

拖起松手和离开窗顶共用一套动作。角色包在 `animation/motion-bindings.json` 的 `roles` 里指定：`lift_start` 是悬空和下落时的循环，`land_start` 是落地动作；`lift_end` 必须和 `lift_start` 一起填，没有 `land_start` 时由它收尾。再填上 `land_heavy`（重落地）和可选的 `land_block`（最重的一档），她会按落下的高度落地：越高蹲得越深，起身越慢，中间的高度在这几段之间混合；向下甩出去的速度也算进高度。触地那一帧就开始落地动作，不等循环播完，过渡用落地动作自己的时长。没有落地动作的角色触地后直接回到待机。下落和落地不进待机和对话手势的候选。

### 给同一个窗沿动作做出角色差异

以探头为例，先决定角色看到了哪一侧的窗沿，以及她可以露出多少身体。角色包自带的专用起势、循环和收尾片段能保留角色辨识度，可作为定制表演的参考。共用的程序动作按屏幕方向驱动脊柱和头，脚保持在原位。不同角色可以先转眼、再探头，或者多停半拍再缩回去，用肩颈时序和停留时间体现个性。

制作扶窗和推窗片段时，可先用人形参考骨架定节奏，再把动作重定向到每个角色。在支撑帧标明哪只手接触窗沿、哪只脚承重、何时松开，把短臂、长袖和携带武器的角色放到同一条窗沿上检查。外部片段适合提供发力和重心转移的参考，随产品分发前需核对素材的许可。

已有的 Kimodo 服务接受提示词和带时间的地面根轨迹，适合离线制作几种伸手、发力、收手节奏；手和脚的位置不能指定。精确到掌心或手指的接触还需要角色专属的握姿、手腕约束和逐角色验收。[Kimodo 动作约束](https://research.nvidia.com/labs/sil/projects/kimodo/docs/key_concepts/constraints.html)

## App 里的 MMD 工程导入

一首 MMD 曲子的整包（文件夹、ZIP 或多选的文件）可以一次导入共享舞蹈库，包里可以有多条身体动作、口型 VMD、多条镜头、多段音源、歌词和舞台模型（PMX，页面上叫「场景」）：

- `dance_tool.py scan` 先把文件分好类：有骨骼关键帧的 VMD 是身体（里面自带镜头的，同时列为一条镜头，没有合适的镜头文件时选它），只有相机关键帧的是镜头，只有表情或眼睛骨骼（両目、左目、右目）关键帧的是口型（表情）VMD，只动伞、球、话筒这类道具的不算舞者，列为忽略，音频按后缀，PMX 见「场景」一条，歌词见「歌词」一条，其余列为忽略。文件夹递归走，跳过隐藏项和 `__MACOSX`；ZIP 展开到临时目录。
- 每条身体按文件名里和别的身体不同的那段起名（如 `…_SampleDancerA_v1.1[f-19].vmd` 和 `…_SampleDancerB_v1.1[f-19].vmd` 分别是 `SampleDancerA`、`SampleDancerB`）。
- 身体 VMD 主名末尾的 `[fN]`（如 `[f-19]`、`[f4930]`）表示动作放在歌曲的第 N 帧（30 fps），音乐偏移缺省取 N / 30 秒，可以是负数：负数表示音乐在这么多秒静音之后才开始。
- 选中的内容里有多首曲子时，扫描按文件夹把文件分成一首一首（`motion/mmd_songs.py`），每首各有自己的身体、口型、镜头、音源和缺省选择；里面的 ZIP 各算一个文件夹。
- 缺省选最长的身体。每位舞者各有一份缺省配套：时长相近的镜头、音源（见下一条）、文件名说是她的口型 VMD（只有一个口型时就用它），以及她自己的音乐偏移。页面上可以逐位改选；口型可以选多个，后面的盖在前面的上面，导入时合成一份。
- 音源按文件名分成整首、伴奏和人声（`motion/zip_import.py` 的 `TRACKS`）。伴奏和人声都有时两个一起选，每位舞者配文件名说是她的那个人声，没有就用没写任何舞者名字的，只有一个人声时大家共用它；否则先选整首，再选伴奏，最后才是人声。
- 场景：有人形骨骼的 PMX 是角色模型，列为忽略；其余的都列进 `stages`。只有一个够大（宽和深都不少于 4 米）的场景时自动选它，否则由用户选。它的贴图在选来的文件夹或 ZIP 里的任何位置都能找到，不算没用上的文件；单独选一个 PMX 时，只在它所在的文件夹里找。`dance_tool.py stages --source <PMX、文件夹或 ZIP>` 给出单独选来的东西里有哪些场景，页面的文件夹图标用它。
- 歌词：LRC（按行，或每个字带 `<分:秒>` 的增强格式）和 SRT 由 `agent/agentd/motion/lyrics.py` 读成一种 JSON：每行的起止秒数，几排文字，有逐字时间的再带每个字的起止。开始时间相差不到 0.1 秒的几行合成一行的几排（原文和译文）；别的行时间重叠时同时显示，后开始的在下面。LRC 的 `[offset:]` 算在内。ASS/SSA 原样保留，转成 UTF-8；它的文字用到的字体（样式、`\fn` 和 `\r` 里写的）按字体文件里的名字去找：先找歌词所在的文件夹、它的下一层文件夹和旁边名字里有 font 或「字体」的文件夹，再找系统的字体目录。文件可以是 UTF-8、UTF-16、Shift_JIS 或 GB18030。读不出一行带时间的文字的列为忽略。这首曲子只有一个歌词文件时选它；有几个时选和音乐或动作同名、名字相近的那个，还分不出就由用户选。
- 页面用 `dance_tool.py import --plan <文件>` 一次导入一批：只检查文件并存一份，VMD 压缩存放、音乐和人声原样存放，场景的 PMX 和贴图存成一个 ZIP，几支舞用同一个场景时只存一份，歌词存成上面的 JSON 或 ASS 原文，用到的字体也各存一份，不烘焙，也不动角色包；一支失败（包括文件读写出错）不影响别的，结果逐支给出；场景读不出来的舞照样导入，结果的 `stage_error` 写着原因；场景缺少或读不出的贴图列在 `stage_left_out`，页面把它们写出来，`media` 换场景时也一样；歌词用到而找不到的字体列在 `fonts_missing`，页面同样写出来，自带 `[Fonts]` 的 ASS 不列。
- 库在 `<角色库>/mmd-library/`：`index.json` 是曲目表，`sources/` 是源文件，`cache/<舞蹈 id>/` 是烘焙好的结果。
- `dance_tool.py bake` 按角色的骨架烘焙：导入后外壳在后台为当前角色逐支烘焙新舞蹈，其余的在第一次播放时烘焙。它写出 `body.json`、`body.keys`，以及有口型时的 `face.json`、有镜头时的 `camera.json`（关掉透视的镜头帧按透视显示）；所有角色共用一份 `music.wav`，有单独的人声时已经混在里面：人声按自己的偏移和音量加上去，峰值会削波时整体调低，渲染器只放这一个文件；有场景时写出 `stage.acstage`，缺了就从库里重做，做不成的不影响舞蹈，预览的 `loaded` 事件用 `stage_error` 报出来，页面写在预览上。外壳把这个目录随 `play_action` 的 `dance` 交给渲染器。播放队列也会提前烘焙下一支。角色包换了就重新烘焙；烘焙不成的记在 `failed.json`。
- 脚只在着地时锁住：落脚后跟着原动作的位移走，抬脚后 0.2 秒内回到转换出的姿势。扭转骨和修形骨按角色自己的动作里学到的规律跟着身体动，裙子等垂挂的布料也一样，再由布料模拟接着算（学到的结果放在 `mmd-library/fits/`，删了会重新学）；手臂的扭转以 VMD 里的为准。关键帧只留还原动作要用的那些（误差不超过 0.05° 和 0.05 mm），以压缩的 EFKEY002 存放。
- 缓存超过设置里的「舞蹈缓存上限」时，先删最久没播放的。
- `dance_tool.py media` 给一首换音乐、人声、场景或歌词，改偏移和人声音量，或设定歌词显不显示：只重做 `music.wav` 或 `stage.acstage`，换歌词什么都不重做，不重新烘焙，id 不变；从没有音乐到有、或从有到没有时，下次播放重新烘焙。
- 歌词的 0 秒是音乐文件的开头：音乐的偏移带着歌词一起动，歌词自己的偏移再加在上面。页面按渲染器报来的进度显示：预览里在画面底部，桌面上在她那块屏幕底部、播放条的位置之上（`stack.html#/dance`），两次进度之间自己往下走；带逐字时间的，唱到哪个字就填到哪个字。ASS/SSA 由 JASSUB（libass）逐帧画，铺满预览画面，桌面上铺满她那块屏幕，窗口也随之变大；文件和字体从 `agentic-complex-ui://app/dance-lyrics/` 取，找不到的字体用 HarmonyOS Sans SC。
- 上限：ZIP 文件 512 MiB，最多 2000 个文件、解压后合计 1 GiB；一个文件夹最多 10000 个文件。

## 格式

格式由 `motion_import/formats.py` 的 `detect` 判断，先看内容、最后看后缀：

1. `Vocaloid Motion Data` 文件头 → `vmd`；`EFGEN001` 文件头 → `generated`；
2. `glTF` 文件头的 GLB 2 → 用了 `VRMC_vrm_animation` 扩展为 `vrma`，否则 `gltf`；
3. `PK\x03\x04` → `zip`；`Kaydara FBX Binary` → `fbx`；
4. 文本以 `HIERARCHY` 开头 → `bvh`；以 `; FBX` 开头 → `fbx`；
5. 以 `{` 开头且是带 `asset` 的 JSON → `vrma` 或 `gltf`（同 2）；
6. 都不是时按后缀：`.vmd`、`.bvh`、`.glb`/`.gltf`、`.vrma`、`.fbx`、`.zip`。

- 能导入的是 `vmd`、`bvh`、`gltf`、`vrma`、`fbx`、`generated`。
- `fbx` 由 `fbx-tool` 读。App 自带这个工具；在源码目录里第一次用到时，由 `characters/agentic_complex_build/motion_import/native/` 的 `build.sh` 或 `build.bat` 编出来（macOS 要有 clang，Windows 要有带 C++ x64 工具的 Visual Studio）。
- `zip` 只认出、不导入（报 `unsupported_format: zip`）。App 侧由 `agent/agentd/motion/zip_import.py` 展开 ZIP。
- `generated` 是角色自己生成并播放过的一段动作：`EFGEN001`、u32 小端长度 n、n 字节的 UTF-8 clip 文档（`metal-actor-clip-v1`），后接它的 EFKEY001 关键帧。曲线已在角色原生骨架上，原样装进动作表（`retarget: "generated"`），clip 的 `curve_provenance.kind` 保持生成动作的种类，编排按它认作「生成」。在「角色 › 生成」里对已收藏的动作点「加入动作库」时，agentd 的 `POST /motions/library/<id>/table` 把它写成这种文件再导入。
- VMD 由 `import_vmd.bake_dance` 重定向。其他格式先读成规范关节上的 `MotionTake`，重采样到 30 fps，再由 `motion_import/bake.py` 按骨骼方向烘到角色原生骨架（`retarget: "humanoid-bone-direction"`）。

## 重定向

- 源动作按骨名映射到规范关节（`take.CANONICAL`，含 `HandTip`）。认不出的骨记进 `unmapped`；缺腿等必需骨报 `unmapped_skeleton: <规范名>`。
- 中性姿势：BVH 是全部通道为 0 时的 OFFSET 层级（全局旋转为单位阵）；glTF、VRMA 是每个节点的缺省 TRS（VRMA 扩展要求它是 VRM T-pose）。旋转都取相对中性姿势的全局旋转。
- 不猜单位、不转轴：源文件的长度单位和上方向原样保留。烘焙只用骨骼方向和相对旋转，所以厘米/米、Y 上/Z 上的同一段动作烘出同样的姿势。
- 缺的关节按中性姿势合成，与单位无关：缺 `Shoulder` 取 `Chest` 与 `Arm` 的中点；缺 `HandTip` 取 `Hand + 0.4×(Hand − ForeArm)`；缺 `ToeBase` 沿面朝方向前伸腿长的 0.12。缺 `Neck1`、VRM 缺 `chest`、Hips 直连脖子时，按 `humanoid_map.SPINE_HEIGHTS` 在 Hips→Head 的连线上补出脊柱和脖子，旋转取下方那根真实骨。缺四肢、Hips 或 Head 仍报 `unmapped_skeleton`。
- 触地在目标骨架空间（米、Y 上）判定，再锁脚。
- glTF 里的镜像节点（行列式小于 0）报 `bad_source: mirrored_node`。

## 上限与覆盖

上限：

- 动作、音乐和表情片段单段最长 360 秒（`motion_import/take.py` 的 `MAX_SECONDS`，舞蹈库导入 VMD 时也按它检查），导入后统一 30 fps。
- ZIP 文件 512 MiB，最多 2000 个文件、解压后合计 1 GiB；一个文件夹最多 10000 个文件。
- 文件大小：VMD、BVH 64 MiB，glTF/GLB/VRMA 256 MiB，背景音乐 256 MiB。
- 采样数：BVH、glTF 的帧数 × 关节/节点数不超过 4,000,000；glTF 的形变权重按 30 fps 展开后不超过 256 MB；BVH 最多 512 个关节。

覆盖：

- 身体和根位移：所有能导入的格式都导入。
- 手指：VMD 照常重定向（`fingers: "retargeted"`）。其他格式的手指骨能映射时也重定向；映射不到时保持 rest（`fingers: "rest"`，告警 `fingers_rest`）。
- 表情：VMD 的表情（身体 VMD 自带的和口型 VMD 的）随舞蹈烘焙。VRMA 表情和 glTF morph 权重进 `tracks.face`：`mmd/expression-names.json` 把 VRM 的预设表情（happy、angry、sad、relaxed、surprised、aa/ih/ou/ee/oh、blink）以及 VRoid、ARKit 的 morph 名对到角色的脸，MMD 的 morph 名也认。源文件的全部名字列在 `source.expressions`；对不上的列在 `tracks.face.unmapped`，告警 `expressions_not_applied`；lookLeft/Right/Up/Down 也在其中，眼睛朝哪看由她自己的注视决定。
- 相机：只有舞蹈有（相机 VMD）；其他格式不导入相机。
- VRMA 的 `lookAt` 忽略；VRMA 非 hips 的平移和所有缩放通道忽略（`translation_ignored`、`scale_ignored`）。

## VMD 导入

### 音乐同步

- `--bgm` 解码为双声道 48 kHz 16 位 PCM：macOS 用系统的 `/usr/bin/afconvert`；Windows 用 `music-decode.exe`（系统的 Media Foundation），来历同 `fbx-tool`。Media Foundation 不读 AIFF，Windows 上 `.aif`/`.aiff`（PCM，或未压缩的 AIFF-C `NONE`/`sowt`）先在 Python 里转成 WAV；Windows N 版要先装 Media Feature Pack。默认从音乐开头取；`--bgm-start` 指定音轨起点（动作第 0 帧对应源音频的这一秒；负数时音乐先补这么多秒静音）。音轨截到动作长度，不够的部分补静音，补齐的帧数记进报告。
- 音乐在这次动作的第一个真实 Metal 提交帧确认后开始。动画时间跟随 `AVAudioPlayerNode` 消费的源采样位置；角色画面隐藏或暂停时两者一起冻结，恢复后继续。循环播放时音轨从零开始；动作被替换或停止时旧音轨停下。
- 这个时钟表示源音频的渲染进度；显示器呈现、音频设备和扬声器各有延迟，它不是声学或端到端的同步精度。

### 覆盖与限制

- 支持 VMD 0002 的身体、根位移、Bezier 插值、手指、扭转和标准足/趾 IK，以及准标准骨骼 腰、肩P、足D、ひざD、足首D。头发、裙子等原模型自己的骨骼不用，她的由物理驱动。重定向以项目自行编写的标准 MMD 控制骨架为源，动作原模型的比例不同会影响效果。
- 表情和眼神：VMD 带 morph 或眼睛骨骼的转动，且角色包有 `original-face-controls.json`（`endfield-original-face-controls-v2`）和 `emotion-lipsync.json` 时，`import_vmd.py` 用 `mmd/morph.py` 把能映射的 morph 和眼睛的转动写成 `face.json`，宿主随舞蹈播放。口型 VMD 的眼神盖在身体 VMD 的上面。照れ、頬染め 等是脸红，只用于脸部材质绑了 `_EmotionMap` 贴图的角色。包里的 `mmd-morph-map.json` 覆盖默认映射。
- 相机：有相机 VMD 时，`import_vmd.py` 写出 `camera.json`；宿主只在 `set_render.camera.track` 为 `stage` 时按它在舞台框里取景。
- 舞台：`python3 -I characters/build.py import_stage <PMX、文件夹或 ZIP> --output <歌曲文件夹>/stage.acstage` 把舞台模型（PMX）和它的贴图写成一个文件。渲染宿主在这首歌的舞蹈里把它画在她身后：预览里一直画，桌面上只在舞蹈占满全屏时画。`dance.json` 的 `to_rig` 让它和舞蹈用同一个比例，她的脚踩在舞台的地面（y = 0）上。舞台按静止姿势画，用漫反射颜色和贴图、透明度、双面，不受灯光影响；她的影子落在上面。
- 不读 MME 的 `.fx` 特效、`.x` 和 `.vac` 配件、舞台自己的动作和灯光，不做完整的 MMD 物理。贴图是 DDS 或 WebP 的材质用它的纯色，命令的 `left_out` 会列出来。
- 竖版取景沿用角色原来的构图，大幅横移或伸展可能超出画框。

## 结构

导入结果 `endfield-motion-import/v1` 的结构在 `motion_import/take.py`。
