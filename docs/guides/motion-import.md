# 导入外部动作

[English](motion-import.en.md) · [文档索引](../README.md)

## 概述

`characters/build.py import_motion`（`characters/agentic_complex_build/import_motion.py`）把 VMD、BVH、glTF/GLB、VRMA、FBX 动作离线导入现有角色包，发布一个新的离线角色库。每个角色都走 `motion_import.pipeline.import_file`；App 里的 `agent/agentd/motion_tool.py import` 用同一个 Python 入口，结果是同一种 `endfield-motion-import/v1`。`build.py import_vmd` 是 VMD 专用的离线入口，多了音乐片段和源模型骨架等选项，见「VMD 导入」。

在 App 里，在「角色 › 动作」导入动作，或直接把 `.vmd`（进舞蹈库）、`.bvh` / `.vrma`（进当前角色动作）拖到桌面角色身上。

## 桌面窗口动作

角色自己走过普通窗口的左右竖边时会进到窗后一小段，重叠部分被前窗挡住，该处的鼠标交给前窗；再往里走她会自行退回。拖到或抬到她身上的窗口不会挡住她。抓起角色并放到窗口前可改变她所处的层次。把角色沿露出的竖边上下拖动，可看到双手和腿交替攀扶。开启「允许坐在窗口顶部」后，角色自由活动会尝试坐到正在遮挡她的窗口顶上：在原地淡出，再以坐姿在窗顶淡入，中间没有位移。角色包需要移动和窗沿坐姿配置，窗口需要露出的顶边，上方要容得下她。坐稳后她随窗移动，窗顶提供支撑，坐姿原配的家具道具会隐藏。她离开窗顶，或窗口关闭、最小化时，按重力落到地面。输入、拖动角色或切换窗口场景时让出这次机会。

「允许角色轻推窗口」默认为关闭。开启后，将角色拖到一扇普通窗口的露出侧边并松手，可触发一次短推；她会先蓄力。macOS 需要辅助功能授权。窗口发生移动、身份改变或已经到达工作区边缘，助手会放弃过期的推窗操作。缩小动态效果会保留遮挡并抑制额外的接触手势。

制作角色专属表演时，可以共用躯干、头、上下臂和腿的标准骨骼槽位。保留每个角色自己的待机和坐姿，动作片段依次标记预备、接触、发力、停留和收势。用角色实际身高和臂展校验接触帧，再在短臂、长袖和带装备的角色上分别预览。原版有完整起、循环、收尾的动作适合制作专属版本。缺失的部分可用下面的离线导入流程，或从动作生成服务建立已审阅的候选库。窗口位置、遮挡和鼠标归属在运行时更新。

### 下落和落地

拖起松手和离开窗顶共用一套动作。角色包在 `animation/motion-bindings.json` 的 `roles` 里指定：`lift_start` 是悬空和下落时的循环，`land_start` 是落地动作；`lift_end` 必须和 `lift_start` 一起填，没有 `land_start` 时由它收尾。触地那一帧就开始落地动作，不等循环播完，过渡用落地动作自己的时长。没有落地动作的角色触地后直接回到待机。下落和落地不进待机和对话手势的候选。

### 给同一个窗沿动作做出角色差异

以探头为例，先决定角色看到了哪一侧的窗沿，以及她可以露出多少身体。角色包自带的专用起势、循环和收尾片段能保留角色辨识度，可作为定制表演的参考。共用的程序动作按屏幕方向驱动脊柱和头，脚保持在原位。不同角色可以先转眼、再探头，或者多停半拍再缩回去，用肩颈时序和停留时间体现个性。

制作扶窗和推窗片段时，可先用人形参考骨架定节奏，再把动作重定向到每个角色。在支撑帧标明哪只手接触窗沿、哪只脚承重、何时松开，把短臂、长袖和携带武器的角色放到同一条窗沿上检查。外部片段适合提供发力和重心转移的参考，随产品分发前需核对素材的许可。

已有的 Kimodo 服务接受带时间的地面根轨迹和末端约束，适合离线制作几种伸手、发力、收手节奏。精确到掌心或手指的接触还需要角色专属的握姿、手腕约束和逐角色验收。[Kimodo 动作约束](https://research.nvidia.com/labs/sil/projects/kimodo/docs/key_concepts/constraints.html)

## App 里的 MMD 工程导入

一首 MMD 曲子的整包（文件夹、ZIP 或多选的文件）可以一次导入共享舞曲库，包里可以有多条身体动作、口型 VMD、多条镜头和多段音源：

- `motion_tool.py mmd-scan` 先把文件分好类：有骨骼关键帧的 VMD 是身体，只有相机关键帧的是镜头，只有表情关键帧的是口型（表情）VMD，音频按后缀，其余列为忽略。文件夹递归走，跳过隐藏项和 `__MACOSX`；ZIP 展开到临时目录。
- 每条身体按文件名里和别的身体不同的那段起名（如 `…_SampleDancerA_v1.1[f-19].vmd` 和 `…_SampleDancerB_v1.1[f-19].vmd` 分别是 `SampleDancerA`、`SampleDancerB`）。
- 身体 VMD 主名末尾的 `[fN]`（如 `[f-19]`、`[f4930]`）表示动作放在歌曲的第 N 帧（30 fps），音乐偏移缺省取 N / 30 秒，可以是负数：负数表示音乐在这么多秒静音之后才开始。
- 缺省选最长的身体、最长的镜头、第一段音源，以及文件名含所选身体名字的口型 VMD（只有一个口型时就用它）。页面上可以逐项改选。
- `motion_tool.py import` 的 `--morph` 给口型 VMD、`--camera` 给镜头 VMD，两者只配 VMD 身体；`--project`、`--role` 记下曲名和这支身体的角色。直接拖进来的多个文件或 ZIP 也按同样的分类取缺省选择，没用上的文件记成告警 `ignored_file`，不再因为「多于一个」失败。
- `motion_tool.py mmd-media` 给库里的一首换音乐或偏移：只换音乐，不重新烘焙，id 不变；当前角色的那一行马上换，别的角色在下一次 `mmd-sync` 只换音乐。
- 上限：ZIP 文件 512 MiB；一个 ZIP 或文件夹最多 256 个文件、合计 1 GiB。

## 工具环境

在仓库根目录创建 pipeline 工具环境（Python 3.12），按 `requirements-mmd.txt` 安装 NumPy：

```sh
uv venv --python 3.12 .local/venvs/pipeline
uv pip install --python .local/venvs/pipeline/bin/python3 \
  -r characters/agentic_complex_build/requirements-mmd.txt
```

## 命令与输出

```sh
.local/venvs/pipeline/bin/python3 -I \
  characters/build.py import_motion \
  --library /absolute/path/to/existing-library \
  --character <id> --character <id> \
  --source /absolute/path/to/walk.bvh \
  --title '导入走路' --output .local/cache/my-motion-generation --export
```

`--output` 必须是新目录，不能在输入库里面。

输出：

- `packages-built/<id>/`：导入后的角色包。
- `library/current.json`：新库，含全部原角色；选中角色的包版本补丁号加 1，默认角色保留。包用 APFS 克隆复制，不改输入库。
- `import-result.json`：数组，每个角色一项，每项是 `take.build_result(...)` 的结果，`created_at` 为 UTC 秒；可用 `take.check_result` 校验。
- 加 `--export` 后还有 `<id>.acchar`。

失败时删掉整个输出目录。离线入口不写库索引 `motion-imports/<角色>/imports.json`；这一步只在 App 的 `motion_tool.py import` 里做。

## 格式

`--format auto`（缺省）时，`motion_import/formats.py` 的 `detect` 先看内容、最后看后缀：

1. `Vocaloid Motion Data` 文件头 → `vmd`；`EFGEN001` 文件头 → `generated`；
2. `glTF` 文件头的 GLB 2 → 用了 `VRMC_vrm_animation` 扩展为 `vrma`，否则 `gltf`；
3. `PK\x03\x04` → `zip`；`Kaydara FBX Binary` → `fbx`；
4. 文本以 `HIERARCHY` 开头 → `bvh`；以 `; FBX` 开头 → `fbx`；
5. 以 `{` 开头且是带 `asset` 的 JSON → `vrma` 或 `gltf`（同 2）；
6. 都不是时按后缀：`.vmd`、`.bvh`、`.glb`/`.gltf`、`.vrma`、`.fbx`、`.zip`。

- 能导入的是 `vmd`、`bvh`、`gltf`、`vrma`、`fbx`、`generated`。
- `fbx` 由 `AAC_FBX_TOOL` 指的 `fbx-motion` 工具读，没有时报 `unsupported_format: fbx_tool_missing`。App 自带这个工具；离线用时可用 `characters/agentic_complex_build/motion_import/native/build.sh <输出路径>` 编出来。
- `zip` 只认出、不导入（报 `unsupported_format: zip`）。App 侧由 `agent/agentd/motion/zip_import.py` 展开 ZIP。
- `generated` 是角色自己生成并播放过的一段动作：`EFGEN001`、u32 小端长度 n、n 字节的 UTF-8 clip 文档（`metal-actor-clip-v1`），后接它的 EFKEY001 关键帧。曲线已在角色原生骨架上，原样装进动作表（`retarget: "generated"`），clip 的 `curve_provenance.kind` 保持生成动作的种类，编排按它认作「生成」。「角色 › 动作 › 生成」收藏的动作由 agentd 的 `POST /motions/library/<id>/table` 写成这种文件再导入。
- VMD 由 `import_vmd.import_motion` 重定向（`retarget: "mmd-vmd"`）。其他格式先读成规范关节上的 `MotionTake`，重采样到 30 fps，再由 `motion_import/bake.py` 按骨骼方向烘到角色原生骨架（`retarget: "humanoid-bone-direction"`）。

## 重定向

- 源动作按骨名映射到规范关节（`take.CANONICAL`，含 `HandTip`）。认不出的骨记进 `unmapped`，告警 `unmapped_bones`；缺腿等必需骨报 `unmapped_skeleton: <规范名>`，可用 `--bone-map` 补。
- 中性姿势：BVH 是全部通道为 0 时的 OFFSET 层级（全局旋转为单位阵）；glTF、VRMA 是每个节点的缺省 TRS（VRMA 扩展要求它是 VRM T-pose）。旋转都取相对中性姿势的全局旋转。
- 不猜单位、不转轴：源文件的长度单位和上方向原样保留。烘焙只用骨骼方向和相对旋转，所以厘米/米、Y 上/Z 上的同一段动作烘出同样的姿势。
- 缺的关节按中性姿势合成，与单位无关：缺 `Shoulder` 取 `Chest` 与 `Arm` 的中点（`shoulder_synthesized`）；缺 `HandTip` 取 `Hand + 0.4×(Hand − ForeArm)`（`hand_tip_synthesized`）；缺 `ToeBase` 沿面朝方向前伸腿长的 0.12（`toe_synthesized`）。缺 `Neck1`、VRM 缺 `chest`、Hips 直连脖子时，按 `humanoid_map.SPINE_HEIGHTS` 在 Hips→Head 的连线上补出脊柱和脖子，旋转取下方那根真实骨（`synthesized_bones: <规范名,…>`）。缺四肢、Hips 或 Head 仍报 `unmapped_skeleton`。
- 触地在目标骨架空间（米、Y 上）判定，再锁脚；`--no-foot-lock` 关闭。
- glTF 里的镜像节点（行列式小于 0）报 `bad_source: mirrored_node`。

## 上限与覆盖

上限：

- 动作、音乐和表情片段单段最长 360 秒（`motion_import/take.py` 的 `MAX_SECONDS`，`motion_tool.py` 导入 VMD 前也按它检查），导入后统一 30 fps。
- ZIP 文件 512 MiB；一个 ZIP 或一个文件夹最多 256 个文件、合计 1 GiB。
- 文件大小：VMD、BVH 64 MiB，glTF/GLB/VRMA 256 MiB，背景音乐 256 MiB。
- 采样数：BVH、glTF 的帧数 × 关节/节点数不超过 4,000,000；BVH 最多 512 个关节。
- glTF 不收 sparse accessor（`bad_source: sparse_accessor`）。

覆盖：

- 身体和根位移：所有能导入的格式都导入。
- 手指：VMD 照常重定向（`fingers: "retargeted"`）。其他格式的手指骨能映射时也重定向；映射不到时保持 rest（`fingers: "rest"`，告警 `fingers_rest`）。
- 表情：VMD 的表情（身体 VMD 自带的，或 `--morph` 给的口型 VMD）进 `tracks.face`。glTF morph 权重和 VRMA 表情只解析，列在 `source.expressions`，不进包（告警 `expressions_not_applied`）。
- 相机：VMD 相机进 `tracks.camera`，只能经 App 导入；离线入口没有相机旗标，其他格式不导入相机。
- VRMA 的 `lookAt` 忽略（告警 `look_at_ignored`）；VRMA 非 hips 的平移和所有缩放通道忽略（`translation_ignored`、`scale_ignored`）。

## VMD 导入

`build.py import_vmd`（`characters/agentic_complex_build/import_vmd.py`）读取现有角色包的真实骨架，生成原生 `ActorArchive` 曲线、动作菜单项和完整包库存，再发布到一个新的离线角色库。它用「工具环境」里的 pipeline 环境，不需要 SciPy；App 的 VMD 导入用 App 内置的 NumPy。

```sh
.local/venvs/pipeline/bin/python3 -I \
  characters/build.py import_vmd \
  --library /absolute/path/to/existing-library \
  --character <id> --character <id> \
  --vmd /absolute/path/to/motion.vmd \
  --bgm /absolute/path/to/music.wav \
  --title '导入舞蹈' --output .local/cache/my-vmd-generation --export
```

- 输出同 `import_motion`：`packages-built/<id>/`、`library/current.json`、`import-result.json`，加 `--export` 后还有各角色的 `.acchar`。导入的动作出现在角色现有的动作菜单里。
- `--source-model original.pmd` 用动作原模型的 PMD 骨架校准；省略时用项目自行编写的标准 MMD 控制骨架。原模型比例不同会影响重定向效果。角色骨架、rest scale、原有动作、网格、shader 和光照资产保留。
- `--start 30 --duration 4` 只导入一段，起止量化到 30 fps。单段最多 360 秒，输入范围和求值内存都有上限；长文件可以分段导入。`--no-foot-ik` 关闭目标脚部修正。
- 每次输出必须是新目录，不能在输入包或输入库里面。失败时清理本次的暂存目录。

### 音乐同步

- `--bgm` 解码为双声道 48 kHz 16 位 PCM：macOS 用系统的 `/usr/bin/afconvert`；Windows 用 `AAC_MUSIC_TOOL` 指的 `music-decode.exe`（系统的 Media Foundation），App 自带它，离线用时可用 `characters/agentic_complex_build/motion_import/native/build_music.bat <输出 exe>` 编出来。Media Foundation 不读 AIFF，Windows 上 `.aif`/`.aiff`（PCM，或未压缩的 AIFF-C `NONE`/`sowt`）先在 Python 里转成 WAV；Windows N 版要先装 Media Feature Pack。默认从动作的 `--start` 位置截取音乐；`--bgm-start` 单独指定音轨起点（动作第 0 帧对应源音频的这一秒；负数时音乐先补这么多秒静音）。音轨截到动作长度，不够的部分补静音，补齐的帧数记进报告。
- 音乐在这次动作的第一个真实 Metal 提交帧确认后开始。动画时间跟随 `AVAudioPlayerNode` 消费的源采样位置；角色画面隐藏或暂停时两者一起冻结，恢复后继续。循环播放时音轨从零开始；动作被替换或停止时旧音轨停下。
- 这个时钟表示源音频的渲染进度；显示器呈现、音频设备和扬声器各有延迟。回执里的 `max_animation_clock_drift_s` 不是声学或端到端的同步精度。

### 库代际与回滚

离线命令不改写输入库，也不改安装版。输出库用独立的 APFS 克隆文件，没有共享的可写链接。新库包含所有原角色，选中角色的包版本补丁号加 1，默认角色保留。

角色包安装器拒绝替换同 ID 的已有包；App 的 VMD 导入走单独的升级流程。离线输出包可以导入一个全新的库；已有 ID 的更新要在离线库切换或发行种子迁移中完成。在 App 里试新库时，把 config.json 的 `character_catalog` 指向新库的 `library/current.json`。回滚时把它改回原库。

### 覆盖与限制

- 支持 VMD 0002 的身体、根位移、Bezier 插值、手指、扭转和标准足/趾 IK。源模型只接受 PMD。未知控制骨骼的覆盖情况写进每次的导入报告。
- 表情：VMD 带 morph，且角色包有 `original-face-controls.json`（`endfield-original-face-controls-v2`）和 `emotion-lipsync.json` 时，`import_vmd.py` 用 `mmd/morph.py` 把能映射的 morph 写成 `animation/face/<clip>.json`，登记进表情库 `facial-animations.json`，宿主随动作播放。包里的 `mmd-morph-map.json` 覆盖默认映射。
- 相机：`motion_tool.py` 的导入从输入文件里认出相机 VMD 时，`import_vmd.py` 写出 `animation/camera/<clip>.json`；宿主只在 `set_render.camera.track` 为 `stage` 时按它在舞台框里取景。`build.py import_vmd` 命令行不收相机 VMD。
- 不导入灯光和 PMX 模型，不做完整的 MMD 物理。
- 竖版取景沿用角色原来的构图，大幅横移或伸展可能超出画框。

## 结构与校验

导入结果 `endfield-motion-import/v1` 的结构与校验在 `motion_import/take.py`。
