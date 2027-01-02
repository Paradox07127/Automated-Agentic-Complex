# 共用错误码表

`errors.json` 是各层报给用户的失败原因表（`schema` `endfield-errors/v1`）。`errors` 每条 `{code, component, severity, retry?, actions}`；它的文字只在 `protocol/i18n/<语言>/errors.json` 的 `<code>.{reason, next}`：`code` 是稳定的 snake_case 码，各层只传它，不自造文案；`component` 是出问题的进程或部分（`renderer` 角色渲染程序、`preview` 实时预览、`agentd` 后台服务、`provider` 模型服务（服务商、网关或自建模型接口，失败原文进 `detail`）、`shell` Electron 外壳、`helper` 系统助手、`import` 导入流程、`library` 角色库与角色包内容）；`reason` 是给用户的一句原因，只说哪个东西出了什么问题；`next` 是一句下一步；`severity` 是 `error`（出了故障）或 `warning`（没坏，只是请求多余或要用户选择）；`retry: true` 表示同一句话再发一次可能成功，没有它的码修好之前不给「重试」。`actions` 是修法动作 id 的有序列表（可为空），每个 id 在顶层 `actions` 表里：`{kind, target}`（按钮文字在 `features.json` 的 `fix.actions`），`kind` 为 `nav`（`target` 是 `web/src/shell/nav.ts` 的 NavTarget）或 `op`（`target` 是 bridge op 或 agentd 路由）。以 `_` 结尾的 `code` 是前缀条目，代表所有以它开头的码（`cli_exit_` 代表 `cli_exit_<n>`）。`package: true` 标出角色包载入不了、重启也没用的码，外壳和页面按它判断。`unknown` 不进表：它表示没认出原因，读取方显示各自的兜底文案。外壳 `ERROR_CODES` 里的每个码、agentd 写进错误记录的每个码都要有一条。`detail_max` 是 `detail` 的最大字符数（Unicode 码点）。只加码不改名；改表或文字后跑 `python3 -I protocol/tools/gen_errors.py --write`（或 `gen_all.py --write`）和 `web/` 的 `npm run i18n:types`，`protocol/tools/tests/test_generated_files.py` 在生成物过期时失败。

## 传递形状

每层传的失败都是 `{code, detail?}`：`code` 取自本表；`detail` 给排障用，是英文或原文细节（错误原文、路径、步骤名），1 到 `detail_max` 个字符，界面折叠显示，不翻译。表里没有的码，界面显示通用文案并带上码和 detail。例外只有外壳的 `failed` 和 `busy`：它们的 `detail` 是用界面语言写好的整句原因，界面原样显示；没写成句子的意外错误用 `op_failed`。

- C3（`protocol/C3-host-ipc/validate.py`）：`character_change_failed` 的 `reason` 就是 code，可选 `detail`；`reason` 可取本表 `component` 为 `renderer` 或 `library` 的码。efw 的 `character_answer` 发的就是这条消息。a2c `hello` 可带 `fallback: {requested, code, detail?}`：启动时要载入的角色 `requested` 没载入、改载了 `character`，`code` 同上。这两处的 `detail` 不受 C3 每个字符串 256 字节的限制。外壳解析：`app/electron/src/common/c3.ts` 的 `failureOf`、`helloFallback`、`detailOf`。
- 实时预览的 `error` 事件：`{event: "error", load_id, reason: <code>, detail?}`，`reason` 取本表 `preview`、`renderer` 或 `library` 的码，原来的英文原因放进 `detail`；外壳用 `failureOf` 解析。
- 渲染器启动：第一帧提交后才发 C3 `hello`，外壳等不到这个进程的 `hello` 就按 `startup_timeout` 结束它；载入失败由退出前的错误行和退出码说明。
- 渲染器退出：非 0 退出前向 stderr（进 avatar.log）打一行 `error: <code>: <detail>`；外壳的 `exitCause`（`app/electron/src/main/child.ts`）只认以 `error:` 开头的行，把它记进 error.jsonl `host_exit` 的 `detail`。退出码只表示大类（78 包与程序不符、69/71 GPU、1 其他），具体原因看这一行的 code。
- agentd HTTP 错误体：`{"error": <code>, "detail"?: <原文>}`，状态码不变；`detail` 同样不超过 `detail_max` 个字符，不放提示词、工具输入或密钥。C6 合同正文不在仓库里，以这里为准。
- `<support>/logs/error.jsonl`（`app/electron/src/common/error-record.ts`）：记录类型 `switch_failed`、`preview_failed`、`import_failed` 的 `message` 里带本表的 code；`agentd_exit`、`helper_exit` 的 `message` 是 `status=<n>` 或 `signal=<name>`，`agentd_unresponsive` 的在它前面加 `no /health answer for <秒> s: `；`detail` 带原文。

## 为什么失败

`faults.json`（`schema` `endfield-faults/v1`）是错误记录和错误报告用的固定名字：`causes` 是失败的原因，`stages` 是做到哪一步，`parts` 是画面程序会出错而继续运行的部分，`outside_exits` 是系统或用户结束一个进程时它的退出方式（信号名、Python 的负数、Windows 的退出码），这样的退出不记也不发，`session_exits` 是其中说明 Windows 正在结束会话的，`not_reported` 是不发报告的原因（网络、对方服务、用户给的内容、磁盘满、没权限、应用有意拒绝），`reported` 是会发报告的 `code`，没列出的不发。判断不出原因就写 `unknown`，不猜。agentd 记日志时用 `extra=fault(error, …)`（`infra/fault.py`）带上异常，记录器取它的位置和原因；同一个异常只记一次。模型、服务或用户也会引起的失败用 `extra=slip(error)`，只有程序自己的错才记。外壳用 `faultOf(error)`（`fault.ts`），只有码没有异常时用 `codeFault(code)`；接住后继续运行的地方用 `slip(error)`（`log.ts`）。内置引擎 Pi 的运行脚本用 `tellFault(error)`（`pi_runner.mjs`）。画面程序用 `logFault` / `log_fault`（部分名，错误）。改表后跑 `gen_errors.py --write`。

## 各层怎么引用

- Electron 与 web：直接 import JSON，类型从生成的 `errors.generated.ts` 取（只含类型，不含数据）：
  - `app/electron/src/...`：`import errors from '<相对路径>/protocol/errors/errors.json' with { type: 'json' };`（与 `protocol/ui-bridge/*.json` 相同写法），`import type { FailureCode, FailureEntry, FailureTable } from '<相对路径>/protocol/errors/errors.generated.ts';`
  - `web/src/...`：`import errors from '<相对路径>/protocol/errors/errors.json';`，类型同上用 `import type`。
  - 读表时把 JSON 断言成 `FailureTable`，按 `code` 建索引；`FailureCode` 用于各层自己发出的码。
- agentd：`from infra.errors_generated import ERRORS, DETAIL_MAX`；`ERRORS` 是 `code -> component`。
- C3 校验器 `protocol/C3-host-ipc/validate.py` 直接读 `errors.json`。
- 渲染器（C/C++/Swift）不读表，只写 code 字符串和 detail；`hc_switch.h` 的 `HC_SWITCH_DETAIL_CHARS` 要与 `detail_max` 一致。
