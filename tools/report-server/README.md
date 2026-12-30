# 错误报告的接收端

接收应用发来的错误报告（`app/electron/src/main/reports.ts`），并把它们还原到源码行。接收端是一个 Cloudflare Worker 加一个 D1 数据库。

- `src/worker.ts`：只收 `POST /v1/report`。报告的每个值都要通过 `app/electron/src/common/report.ts` 的 `isReport`，否则答 400。每个地址每分钟最多 30 份，超过答 429。地址只用来限次数，不写进数据库；平台自己的日志在 `wrangler.jsonc` 里关着。
- `schema.sql`：`daily` 记每种错误每天的份数，`samples` 每种每天留最多 5 份原文。每天 03:17（UTC）清理一次，一份报告最多留 82 天；D1 自己的历史还会再留 7 天。
- `reports.ts`：读出报告，按出错的源码行归组。

## 第一次部署

在本目录运行。需要一个 Cloudflare 账号，不用自己的域名：对外地址是它送的 `<项目名>.pages.dev`，由 `pages/` 转给接收程序。不用 `workers.dev`，它在中国大陆连不上。

1. `npm ci`，再 `npx wrangler login`，在浏览器里登录并授权。
2. `npx wrangler d1 create reports`，把输出的 `database_id` 填进 `wrangler.jsonc`。
3. `npx wrangler pages project create <项目名> --production-branch main --force`，把项目名填进 `pages/wrangler.jsonc` 的 `name`。不加 `--force` 会建成 Workers 项目，没有 `pages.dev` 地址。
4. `npm run deploy`。它先建表，再发布接收程序和对外地址。
5. 把 `https://<项目名>.pages.dev/v1/report` 填进 `protocol/ids.json` 的 `urls.error_reports`。这一项为空时，应用不发送。

以后改了代码，只跑第 4 步。

## 在本机试

`npm run dev` 在本机起接收端。用 `AAC_REPORT_URL=http://127.0.0.1:8787/v1/report` 构建外壳，从源码运行的应用就会发到这里；不设这个变量时，从源码运行的应用不发送。

## 看报告

```bash
node tools/report-server/reports.ts --days 14
```

每行是一处错误：编号、部分、错误代码、类型、源码位置、份数。后面加编号，看完整的位置和前后几行源码；默认只看在 GitHub 上发布过的版本；`--unreleased` 只看没发布过的，也就是自己打的包；`--build 0.3.4` 只看一个版本；`--html 文件` 写成网页；`--json` 给程序读；`--local` 读本机接收端的。

和电脑有关的错误，另有一行电脑配置、一行模型版本，和一行内存判断：

| 判断 | 依据 |
| --- | --- |
| `ran out, as the program itself says` | 程序自己报了内存或显存不足 |
| `had room: a fault of the program` | 出错前空闲内存和显存都在 5% 以上 |
| `full, and the failed part kept growing: likely our leak` | 快满了，出错的部分占用一直在涨 |
| `full with what the failed part had loaded: too large for this machine` | 快满了，出错的部分占了 10% 以上，没有一直涨 |
| `full of other programs` | 快满了，出错的部分占不到 10% |
| `not known` | 没有出错前 60 秒内的读数 |

内存每 10 秒读一次，两次之间突然占满会看成「有空闲」，除非程序自己报了不足。

显卡写成编号（`nvidia 2684`）。要显示型号，把 [pci.ids](https://pci-ids.ucw.cz/) 存成 `.local/cache/pci.ids`。

源码行的来源：后台服务按报告里的提交从 Git 读；界面和外壳用源码对照文件；原生程序用调试符号。后两样在发布时存进 `.local/symbols/<版本>/<mac 或 windows>/`，不随应用发出去。删掉一个版本的目录后，那个版本的界面、外壳和原生错误只剩编译后的位置。还原 Windows 原生程序要先装 LLVM（`brew install llvm`）。
