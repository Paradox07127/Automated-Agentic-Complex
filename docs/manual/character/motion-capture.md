---
id: motion-capture
group: character
title: 视频动捕
order: 9
plugin: motion_capture
target: {"page":"features","item":"plugins.motion_capture"}
related: mmd, motion-generation, filters
---

让她照着视频里的人动。可以边播视频边跟着跳，也可以选一段视频，把动作提取出来看。这项功能默认关着，macOS 和 Windows 都能用。

它要一个动捕服务，应用里没有自带，得自己装，装法在网站上这一页的后半部分。

## 两种用法

| 用法 | 看什么 | 结果 |
| --- | --- | --- |
| 实时跟跳 | 你选的一个窗口或一块屏幕 | 桌面上的她马上跟着动，还能跟表情和眼神 |
| 本地视频 | 一个视频文件的前 15 秒 | 做成一段动作，在页内预览里看，没有表情 |

> [!NOTE]
> 提取出来的动作只能在这一页看，不能存进动作库，也不能在桌面上播放。想要能反复跳的，用 MMD 文件[导入舞蹈](mmd.md)。

## 打开并连接

1. 在[功能 › 视频动捕](app:features/plugins.motion_capture)点「开启」，等几秒，后台服务会自己重启。
2. 在[动捕服务](app:features/svc_mocap)里选连接方式：「地址」「SSH」或「本机命令」，填好后点底部的「应用」。默认是「关闭」。
3. 服务设了[令牌](app:features/mocapToken)的话，粘贴进来点「保存」；没设就空着。换了地址要重新填。
4. 在「测试连接」一行点「测试」。写着「已连通」，就好了。

只有实时跟跳要系统权限：在 Mac 上，到[设置 › 隐私与数据 › 系统权限](app:settings/privacy/perms)给「屏幕录制」。Windows 不用给。

## 实时跟跳

> [!WARNING]
> 实时跟跳不看[排除名单](../privacy/filters.md)，也不避开无痕窗口和密码框。你选了哪个窗口或屏幕，它就一直读哪个，这是有意这样设计的。跟跳时别打开私密的内容，能选窗口就不要选整块屏幕。动捕服务在另一台电脑上时，这些画面会发到那台电脑。

1. 先播放视频，让人物全身都在画面里。
2. 打开[角色 › 舞蹈](app:character/mmd)，点「视频动捕」页签，「来源」选「实时跟跳」。
3. 在「共享画面」里选窗口或屏幕。没看到你要的，点「刷新画面」。
4. 点「开始实时跟跳」。装好服务后第一次开始要先准备模型，Mac 上可能要等一两分钟，以后几秒就好。

写着「人体已锁定」和「桌面同步中」，她就在跟着动了。旁边是每秒画面数和延迟。

画面里有好几个人时，她跟动得最多的那个。那个人离开了、镜头切走了，或者停下来而别人一直在大幅跳，她才改跟别人。

> [!NOTE]
> 播放视频的窗口不要最小化，也不要被别的窗口完全盖住：浏览器会停止画视频，她看不到人，就回到自己的动作。露出一小块就行。

点「停止跟跳」结束。下面这些情况也会自己停：

- 切到「舞蹈库」、离开这一页，或关掉主窗口。
- 换了角色，或把她隐藏起来。
- 暂停了屏幕观察，或电脑锁屏、睡眠。

画面只用来认动作，不保存。应用自己的窗口不会出现在列表里。

## 从视频提取

1. 「来源」选「本地视频」，点「选择视频…」。
2. 选「识别方式」，点「开始提取」。
3. 做好后点「播放」，左边的预览里她会做一遍。不满意就换个选项，再点「开始提取」；「再提取」是用同样的选项重做一遍。

视频支持 MP4、MOV、WebM、MKV 和 AVI，不超过 256 MB。只取前 15 秒，想要后面的，先把视频剪好。

| 识别方式 | 效果 |
| --- | --- |
| 自动（默认） | 服务有 NVIDIA 显卡和高精度模型时用高精度，否则用极速 |
| 本机极速 | 快，Mac 和 Windows 都能用 |
| 高精度 GPU | 更准，服务要装好高精度模型，最好有 NVIDIA 显卡 |

写着「自穿模」的数字越小越好，它是身体各部分穿到一起的画面数。

应用只留最近 8 段供你播放，后台服务重启后清空。

## 识别选项

| 选项 | 效果 | 默认 |
| --- | --- | --- |
| 3D 手指 | 跟着手指动。关掉后手保持自然的样子，会快一点 | 开 |
| 表情与眼神 | 跟着表情和视线，只有实时跟跳有 | 开 |
| 二次元修正 | 按她的身材调整姿势 | 开 |

## 花费

动捕不用聊天模型，也不按次收费，只占用运行服务的那台电脑。

提取时，**整个视频文件**都会发给动捕服务；跟跳时，发的是你选的窗口或屏幕的画面。服务装在另一台电脑上，就会发到那台电脑。不提取也不跟跳时，什么都不发。

## 常见问题

| 写着 | 怎么办 |
| --- | --- |
| 后台未连接动捕服务 | 点「前往连接」，选连接方式并点「应用」 |
| 无法连通动捕服务 | 看服务开着没有，地址对不对 |
| 动捕服务响应超时 | 换短一点的视频，或换「本机极速」 |
| 动捕服务出错 | 令牌不对，或服务没装你选的那种识别方式。把「识别方式」改回「自动」，再点「测试」 |
| 未能获取屏幕或窗口画面 | 在 Mac 上看「屏幕录制」给了没有；窗口关掉或换了，点「刷新画面」重选 |
| 搜索人体中 | 画面里没找到人。让人物大一点、全身露出来，播放视频的窗口别被完全盖住 |
| 未检测到可共享的屏幕或窗口 | 先让她显示出来，结束「暂停观察」，再点「刷新画面」 |
| 仅后台分析 | 动作认出来了，但没送到桌面上的她，看她是不是显示着 |

**她认错了人**：两个人叠在一起时可能跟错，几秒内会换回动得最多的那个。画面里最好只有一个人。

<!-- web -->

## 部署动捕服务

服务的代码在[本项目的仓库](https://github.com/Paradox07127/Automated-Agentic-Complex)的 `mocap` 文件夹里。它比动作生成难装：识别用的模型和代码不会自动下载，要你自己从各项目取来。

| 识别方式 | 用在 | 硬件 |
| --- | --- | --- |
| 本机极速 | 实时跟跳和本地视频 | Apple 芯片的 Mac，或带 NVIDIA 显卡的 Windows |
| 高精度 GPU | 只有本地视频 | NVIDIA 显卡 |

先装「本机极速」就够用。**只装高精度，实时跟跳用不了。**

### 第 1 步：装运行环境

装好 Git 和 Python 3.12，下载仓库：

```bash
git clone https://github.com/Paradox07127/Automated-Agentic-Complex.git
cd Automated-Agentic-Complex
```

**Mac**：

```bash
python3.12 -m venv ~/mocap-service/venv
~/mocap-service/venv/bin/pip install --require-hashes -r mocap/requirements-mac.lock
mkdir -p ~/mocap-service/weights
```

**Windows**（驱动 580 或更新，在 PowerShell 里）：

```powershell
py -3.12 mocap\setup_windows.py D:\mocap-service
```

它最后会打印一条启动命令，记下来。

### 第 2 步：放好代码和模型

把用到的项目下载到部署目录，文件夹名照这里写：

| 项目 | 放在 | 用处 |
| --- | --- | --- |
| [InstantHMR](https://github.com/Naturalpad-studio/InstantHMR) | `InstantHMR` | 本机极速 |
| [GEM-X](https://github.com/NVlabs/GEM-X) | `GEM-X` | 高精度 GPU |
| [FAH](https://github.com/noahcao/FAH) | `FAH` | 本地视频里更准的手指，可选 |

再把模型文件放进 `weights`：

| 文件 | 用处 |
| --- | --- |
| `instanthmr-medium-fit1.onnx`、`mhr-body.onnx`、`yolox_tiny.onnx` | 本机极速，三个都要 |
| `face_landmarker.task` | 表情与眼神，来自 [MediaPipe](https://ai.google.dev/edge/mediapipe/solutions/vision/face_landmarker) |
| `gemx/body_s240000.ckpt`、`gemx/yolox_humanart.onnx`、`soma/` 文件夹 | 高精度 GPU |
| `fah/fah/model.pt`（或 `fah/fah-s/model.pt`）、`sam-3d-body-dinov3/model_config.yaml` | FAH 手指，可选 |

各项目有自己的许可，用之前先看一下。

### 第 3 步：启动并连接

**让应用启动它**：连接方式选「本机命令」，地址填 `http://127.0.0.1:48840`，「命令」填下面一行，路径换成你自己的完整路径，不能用 `~`。

Mac：

```text
"<部署目录>/venv/bin/python3" "<仓库>/mocap/server.py" --port 48840 --weights-dir "<部署目录>/weights" --instanthmr-dir "<部署目录>/InstantHMR" --fah-repo "<部署目录>/FAH"
```

Windows 填安装脚本打印的那一行，样子是：

```text
"<仓库>\mocap\run_windows.bat" "<部署目录>\venv\Scripts\python.exe" "<部署目录>\weights" 48840 --instanthmr-dir "<部署目录>\InstantHMR" --gemx-repo "<部署目录>\GEM-X" --fah-repo "<部署目录>\FAH"
```

**自己启动它**：在终端里运行同一条命令，连接方式选「地址」。检查它：

```bash
curl http://127.0.0.1:48840/v1/health
```

| 返回 | 意思 |
| --- | --- |
| `"ok": true` | 可以用了，`available_backends` 是装好的识别方式 |
| `"reason": "weights_missing"` | 模型文件不全，或放错了位置 |
| `"face_ready": false` | 缺 `face_landmarker.task`，表情跟不上 |

**在另一台电脑上**：连接方式选「SSH」，填「SSH 主机」，地址填 `http://127.0.0.1:48840`。那台电脑要能免密码登录，两边用同一个端口。

### 加一个令牌

服务不设令牌也能用，这时谁能连上谁就能用。想设的话，把令牌写进一个只有一行的文件，在命令末尾加 `--token-file "<令牌文件>"`，再把同一个令牌填到应用里。

> [!WARNING]
> 服务默认只听 `127.0.0.1`。不要把端口直接开放出去，要连另一台电脑就用 SSH：跟跳的画面走 `http://` 时是明文。
