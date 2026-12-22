# 部署语音服务

[English](tts-deploy.en.md) · [文档索引](../README.md)

## 概述

GPT-SoVITS 语音服务是独立于 Agentic Complex.app 的可选服务。应用只保存服务的接法、地址和令牌，不携带镜像或权重。服务的结构见[语音合成服务](../architecture/voice.md)。

默认只在服务机器的回环地址上发布端口，并且只接受回环 `Host`（`voice/tts-service/auth.py`）。部署时加 `--bind` 才对别的机器开放，见「从 Agentic Complex 连接」。容器里的运行时根目录是 `/srv/tts`（`AAC_VOICE_ROOT`），上游代码在 `/opt/GPT-SoVITS`（`AAC_GPT_SOVITS`），`voice/tts-service/deploy/compose.yaml` 已设好。

## 准备权重

共用底模需要自行准备；仓库和镜像不包含它们，也不自动下载。`pretrained_models`、`G2PWModel` 和 `nltk_data` 的压缩包在 [XXXXRT/GPT-SoVITS-Pretrained](https://huggingface.co/XXXXRT/GPT-SoVITS-Pretrained)；里面没有 `gsv-v5-pretrained`，要从 [lj1995/GPT-SoVITS](https://huggingface.co/lj1995/GPT-SoVITS/tree/main/gsv-v5-pretrained) 另外下载，放进 `pretrained_models/`。角色的声线是声线包，装好服务后再上传（见下文「安装声线」）：

```text
<root>/
  weights/
    pretrained_models/          # GPT-SoVITS 的底模、hubert、roberta，含 gsv-v5-pretrained/s2Gv5turbo.pth
    G2PWModel/                  # 中文多音字模型
    models/nltk_data/
    tools/frontend_lexicon.py  # 仅启用 game_lexicon 的声音需要
  state/
    tts-token                   # deploy.sh 在缺失时创建
  voices/<voice_id>/            # 已装声线，由 PUT /voices/<voice_id> 写入
```

容器内 `weights/` 对应 `/srv/tts`，`state/` 对应 `/srv/tts/state`（这两个只读挂载），`voices/` 对应 `/srv/tts/voices`（可写）。推理配置和调试音频写入 `<root>/output/<voice_id>/`。

## 安装声线

声线包只供你在自己的设备上部署使用，不要分发或上传到公开位置。

声线包（`<voice_id>-<version>.endfield-voice`）的格式见[语音合成服务](../architecture/voice.md#声线包)。在 Agentic Complex 的角色页导入，或直接上传：

```sh
curl -X PUT -H "Authorization: Bearer $(cat <root>/state/tts-token)" --data-binary @si-20261130.1.endfield-voice http://127.0.0.1:9888/voices/si
```

服务校验整个包和它依赖的底模后才换入；同一 `voice_id` 再上传就替换旧版本。`GET /voices` 列出已装声线。上传时 `voices/` 所在的盘要有包大小两倍再加 256 MiB 的空闲空间。

## 启动

服务机器需要 NVIDIA GPU、支持 CUDA 12.8 的驱动、Docker Engine、Compose v2 插件、NVIDIA Container Toolkit，以及用于创建令牌的 Python 3。镜像在 `Dockerfile` 里固定 GPT-SoVITS 提交、CUDA 镜像摘要、Ubuntu apt 快照和 torch/torchaudio cu128 版本。Python 依赖只按 `voice/tts-service/requirements-tts.lock` 安装，每个文件带哈希；其中只有源码包的依赖在镜像里编译。

在仓库根目录运行（也可从其他目录用脚本的完整路径运行）：

```sh
bash voice/tts-service/deploy/deploy.sh --root /srv/agentic-complex-tts --port 9888
```

`--root` 必须是当前用户可写的数据目录；`--port` 是主机端口。用非 root 服务账户执行。脚本创建 `weights/`、`state/`、`voices/` 和 `output/`，随后构建镜像并启动 Compose 服务。容器使用运行脚本的 UID/GID，令牌文件因此仍属于服务进程用户。

令牌不存在时，脚本用 `secrets.token_urlsafe(32)` 创建 `<root>/state/tts-token`，权限为 0600；已有文件保持不变。输出只显示文件位置，不显示令牌内容。你在本机打开这个文件，把令牌填进 Agentic Complex。保留这个 `state` 目录，重启服务就不需要更换令牌。服务启动时拒绝缺失、空白、权限过宽、所有者不符或是符号链接的令牌文件。

## 从 Agentic Complex 连接

在「功能 › 语音」的「语音接口」里选「口型同步接口」，选好「运行方式」，填好地址后点底部的「应用」；再填「令牌」，点「测试连接」。`GET /health` 不需要令牌；合成请求带 `Authorization: Bearer <token>`。运行方式有三种：地址、SSH、本机命令。字段和校验见[外壳](../architecture/shell.md#外置服务)。

### 同一台机器：本机命令或地址

服务和 Agentic Complex 在同一台机器上时，选「地址」，填 `http://127.0.0.1:<port>`。也可以选「本机命令」，由 Agentic Complex 运行启动命令，填同样的回环地址。

### SSH

服务在另一台机器上时，选「SSH」，填 SSH 主机和 `http://127.0.0.1:<port>`。Agentic Complex 开 `ssh -N -L <port>:127.0.0.1:<port> <主机>`，本机端口和远端端口相同；服务的远端端口要和这个 `<port>` 一致。主机要能免密码登录（`BatchMode`）。

### 按需启动脚本

SSH 下可以再填远端的启动脚本路径。Agentic Complex 和 agentd 在 TTS 没起来时执行：

```sh
ssh -o BatchMode=yes -o ConnectTimeout=5 -- <主机> <脚本> ensure
```

脚本按第一个参数做一件事，从标准输出回复：

| 参数 | 做什么 | 第一行回复 |
|---|---|---|
| `ensure` | 服务没起来就启动，等它可用 | `ready <秒>` 或 `fail <原因>` |
| `stop` | 停掉服务 | `stopped` 或 `fail <原因>` |
| `status` | 只查看 | `running …` 或 `stopped` |

最小示例（只示范输入输出，`start_service`、`stop_service`、`service_up` 由你实现）：

```sh
case "$1" in
  ensure) service_up || start_service
          service_up && echo "ready 20" || echo "fail start_timeout" ;;
  stop)   stop_service && echo stopped || echo "fail stop_error" ;;
  status) service_up && echo "running pid=1234" || echo stopped ;;
esac
```

保存带脚本的记录或「本机命令」时，Agentic Complex 先弹确认框，说明将在哪台主机上执行什么。

### 局域网直连

部署时加 `--bind 0.0.0.0`（或这台机器某个网卡的 IPv4 地址）：

```sh
bash voice/tts-service/deploy/deploy.sh --root /srv/agentic-complex-tts --port 9888 --bind 0.0.0.0
```

脚本因此让服务接受任意 `Host`。在「功能 › 语音」选「地址」，填 `http://<服务机器地址>:<port>`，令牌仍然必须填。

## 手动部署

不用 Docker 时，把 `voice/tts-service/` 的代码放到 TTS 主机上，用装好 GPT-SoVITS 依赖的 Python 运行 `python serve_tts.py [port]`。启动前设好：

- `AAC_TTS_TOKEN_FILE`：令牌文件，例如 `<TTS 根目录>/state/tts-token`。建令牌：

  ```sh
  python3 -c "import secrets;print(secrets.token_urlsafe(32))" > <TTS 根目录>/state/tts-token && chmod 600 <TTS 根目录>/state/tts-token
  ```

- `AAC_VOICE_ROOT`：TTS 根目录，默认 `/srv/tts`，布局同上面的 `weights/`。仅启用 `game_lexicon` 时才从 `<TTS 根目录>/tools/` 导入 `frontend_lexicon.py`。
- `AAC_GPT_SOVITS`：GPT-SoVITS 代码目录，默认 `<TTS 根目录>/GPT-SoVITS`。

把 `protocol/C2-speech-stream/phone-vowel-map.json` 平铺拷到 `serve_tts.py` 所在目录；服务从那里读映射表。

## Windows

Windows 上不用 Docker，原生安装。需要 NVIDIA 显卡（8 GB 显存可用）、[uv](https://docs.astral.sh/uv/)、Git 和 Visual Studio C++ 生成工具（pyopenjtalk、jieba_fast、opencc 从源码编译）。在仓库根目录的 PowerShell 里运行：

```powershell
powershell -ExecutionPolicy Bypass -File voice\tts-service\deploy\windows\install.ps1 -Root D:\agentic-complex-tts
```

脚本用 uv 装 Python 3.10，在 `-Root` 下克隆固定提交的 GPT-SoVITS，从 `voice/tts-service/requirements-tts-windows.lock` 按哈希装依赖（与 Linux 锁共有的依赖版本相同），把服务文件拷到 `<根目录>\service\`，没有令牌时建 `<根目录>\state\tts-token`，并把它的访问权限只留给当前用户。再跑一次就更新服务文件。

底模自己放：`pretrained_models` 放到 `<根目录>\GPT-SoVITS\GPT_SoVITS\pretrained_models\`，G2PW 模型放到 `<根目录>\GPT-SoVITS\GPT_SoVITS\text\G2PWModel\`，`nltk_data` 放到 `<根目录>\models\`。启用 `game_lexicon` 的声线还要 `<根目录>\tools\frontend_lexicon.py`。然后启动：

```powershell
<根目录>\start.ps1 -Port 9888
```

`start.ps1` 在前台运行，默认只听 `127.0.0.1`；加 `-Bind 0.0.0.0` 开放给局域网。Agentic Complex 和服务在同一台机器时，连接方式选「地址」，填 `http://127.0.0.1:9888`。

## MFA（可选）

设环境变量 `AAC_MFA_PYTHON=<mfa-env>/bin/python` 后，服务启动时用这个解释器起一个 `mfa_worker.py` 子进程，预载中日两套 gsvlex 词典和声学模型，所有流共用。没设就不启用 MFA，只发 revision 1 的口型 cue。

声学模型默认取 `<TTS 根目录>/models/mfa_root`，可用 `MFA_ROOT_DIR` 改；生成的词典和 FST 缓存在 `mfa_worker.py` 旁边的 `mfa-lexicon/`。服务主进程不加新依赖：kalpy 和 MFA 只装在子进程的环境里，版本见 `voice/tts-service/requirements-mfa.lock`。

## 调试

设 `AAC_TTS_KEEP_FILES=1` 时，流式端点每个请求在 `output/<voice_id>/` 写 WAV 和 `.metrics.json`。默认不写。

## 限制

- 镜像不包含 MFA 环境，Docker 部署的服务只发 MRTE 的 revision 1 cue。
- 镜像不配置 TLS。局域网直连时流量是明文的，令牌和语音文本在网络上可见；只在自己信任的网络里这样用。
