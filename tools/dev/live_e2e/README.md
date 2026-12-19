# 实时协作端到端实测

用真东西跑一遍屏幕协作并量出来：开发控制台起的真外壳（agentd、渲染器、helper）、真实实时模型（Mini）、本工具自建的目标窗口、在真协作栏里输入请求，结果从日志、agentd 的记录和目标窗口的辅助功能树独立读回。只在 macOS、有人登录的桌面会话里跑。

```sh
bash tools/platform/gpu-lock.sh live-e2e \
  python3 -I tools/dev/live_e2e/run.py --scenario all --repeats 3 --out <输出目录> [--work <临时目录>]
```

`--scenario` 取 `open`、`ask`、`act-one`、`act-many`、`stop`、`dormant-wake` 或 `all`。它会自己起、停开发控制台，所以开发控制台不能已经在跑（端口 `48780`、`48790` 和调试端口 `48797` 都要空着）。要在 gpu 锁下跑，并且后台运行；构建外壳和渲染器的那段时间另外持有 `private-build` 锁。

## 它启动什么、改什么

- 用 `swiftc` 编出两个小程序放进 `--work`：目标窗口 `LiveE2EFixture.app`（bundle id `local.live-e2e.fixture`，无 Dock 图标；窗口「Live E2E Fixture」里有 `Back`、`Next`、`Reset` 三个按钮、一个 Notes 输入框和大字的 `Step N of 12`；每次按键带时间写进自己的账本）和读回工具 `ax`（辅助功能树、前台应用、窗口列表，及按下外壳对话框的按钮）。
- 起 `tools/dev/dev_console.py --attention`，外壳参数加 `--remote-debugging-port=48797`（只听 127.0.0.1，运行结束即关）和 `--open-desktop-command=ring@20`（外壳启动 20 s 后用快捷键同一条路径打开轮盘）。
- 运行前把开发控制台的 `support/config.json` 改为 `live_provider` = `gpt-realtime-2.1-mini`、`live_scope` = `window` 并开 `screen_live`、`screen_reading`、`computer_use`、`screen_awareness`；把 `agentd-state/blacklist.json` 改为「只读允许名单」且名单里只有目标窗口，所以会话和代操作都看不到、碰不到别的窗口。两个文件的原样先存进 `--work/backup/`，结束时（包括失败）放回。

## 每个场景做什么

| 场景 | 做法 | 量什么 |
|---|---|---|
| open | 每次重启外壳；轮盘出现后在轮盘页面按数字键选「玩法」再选「协作」；首次说明框用辅助功能按「开始协作」 | 到协作栏窗口出现、文字就绪、agentd 会话开启的毫秒数；输入框和窗口焦点；目标窗口是否仍在前台 |
| ask | 栏里输入「这个窗口里有几个按钮？」回车 | 到受理、第一句可见文字、出声；回答是否与读回的按钮数（3，不含标题栏圆钮）一致 |
| act-one | 「点击 Next」 | 宣布行、首次派发、目标收到点击、核实、结果行；读回步数；有没有确认卡 |
| act-many | 「一直点击 Next，直到显示 Step 12 of 12」 | 核实步数、目标收到点击数、进度行数和时间、总用时、模型坏行与忽略行、最后读回步数 |
| stop | 同上，目标收到第三次点击后输入「等等」 | 「等等」回车到最后一次点击；之后又点了几次；会话是否仍开着 |
| dormant-wake | 空闲到会话待命，再等 10 s，然后在栏里按一次 Shift，再输入一句 | 空闲到待命的秒数、待命时收到的帧和开流次数、按键到醒来、到请求受理 |

每次还记：`/live/state` 的用量差（请求、输入 / 图像 / 缓存 / 输出 token）、`unknown` 结果、拒绝原因，以及这段时间 agentd 和外壳日志里所有 WARNING / ERROR 行。总预算 150 次模型请求，每次场景开始前按上限估算，超了就记「未运行：预算」。

## 规则

- 只操作自己建的目标窗口和开发控制台自己的窗口；不碰已安装的 `Agentic Complex.app`（端口 `48800`）和别的 app。
- 不发系统级合成输入：协作栏和轮盘的按键、点击、文字都通过 Chrome DevTools 协议直接发给外壳的那个页面，其他 app 收不到。点击目标窗口的只有被测的代操作本身。
- 只截目标窗口（`screencapture -x -o -l <窗口号>`），不截整屏，不录屏。
- 不打印、不保存 API 密钥；只读 agentd 的 `ui-runtime.json` 来查 `/live/state`。
- 结束时用协作栏的「结束协作」结束会话，再按自己启动的进程号停开发控制台和目标窗口。
- 某个场景没法如实驱动（例如输入没进到栏里），就记「未运行」和原因，不拿别的东西顶替。

## 读报告

输出目录里有 `report.json`（每次重复的指标、栏里每次状态变化、journal 每一步、目标账本、读回树，以及各场景中位数）、`report.md`（开头写哪些是真的、哪些绕过了，每个场景一张表，最后列日志里的警告和错误）、`shots/`（每次结束时目标窗口的截图）和 `console.log`（开发控制台的输出）。

- 「回车 → …」的时间是本工具按下回车到协作栏页面里文字变化（页面时钟）或目标窗口账本的时间，同一台机器的墙钟；「提交 → …」取自 agentd 自己的计时（journal 结束步的 `timings_ms`）。
- 协作栏的状态每 50–100 ms 轮询一次进度，开窗类的毫秒数有这个粒度。
- `sessions` 是 agentd 的 `live session summary` 和外壳的 `collaboration ended` 行，可以和各场景的用量差对账。
