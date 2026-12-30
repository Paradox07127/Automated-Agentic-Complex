# The error report receiver

Takes the error reports the app sends (`app/electron/src/main/reports.ts`) and traces them back to source lines. The receiver is a Cloudflare Worker with a D1 database.

- `src/worker.ts`: takes `POST /v1/report` only. Every value of a report has to pass `isReport` of `app/electron/src/common/report.ts`, or the answer is 400. One address may send 30 a minute, then the answer is 429. The address only limits the rate and is not stored; the platform's own logs are off in `wrangler.jsonc`.
- `schema.sql`: `daily` counts the reports of each failure a day, `samples` keeps up to 5 of each a day as they came. A cleanup every day at 03:17 UTC keeps a report for 82 days at most; D1's own history holds it for 7 more.
- `reports.ts`: reads the reports and groups them by the source line that failed.

## First deployment

Run these in this directory. You need a Cloudflare account but no domain: the public address is the `<project>.pages.dev` it gives, and `pages/` hands its requests to the receiver. `workers.dev` is not used, as it cannot be reached from mainland China.

1. `npm ci`, then `npx wrangler login`, and sign in and authorize in the browser.
2. `npx wrangler d1 create reports`, and put the `database_id` it prints into `wrangler.jsonc`.
3. `npx wrangler pages project create <project> --production-branch main --force`, and put the project's name into `name` of `pages/wrangler.jsonc`. Without `--force` it becomes a Workers project, which has no `pages.dev` address.
4. `npm run deploy`. It creates the tables, then publishes the receiver and the public address.
5. Put `https://<project>.pages.dev/v1/report` into `urls.error_reports` of `protocol/ids.json`. While it is empty the app sends nothing.

After a later change, run step 4 only.

## Trying it on this computer

`npm run dev` starts the receiver locally. Build the shell with `AAC_REPORT_URL=http://127.0.0.1:8787/v1/report` and an app run from source sends to it; without that variable, an app run from source sends nothing.

## Reading the reports

```bash
node tools/report-server/reports.ts --days 14
```

Each line is one failure: its id, the part, the error code, the type, the source place and the number of reports. Add an id to see every place with the lines around it; only versions released on GitHub show, and `--unreleased` shows only the others, which are packages of our own; `--build 0.3.4` reads one version; `--html FILE` writes a page; `--json` is for programs; `--local` reads the local receiver.

A failure that depends on the computer also has a line with the machine, one with the model's version and one that judges the memory:

| Judgement | From |
| --- | --- |
| `ran out, as the program itself says` | The program reported that memory or graphics memory ran out |
| `had room: a fault of the program` | More than 5% of both was free just before |
| `full, and the failed part kept growing: likely our leak` | Nearly full, and what the failed part held had kept growing |
| `full with what the failed part had loaded: too large for this machine` | Nearly full, the failed part held over 10% and had not kept growing |
| `full of other programs` | Nearly full, the failed part held under 10% |
| `not known` | No reading in the 60 seconds before |

The memory is read every 10 seconds: one that fills up between two readings looks as if it had room, unless the program itself reported it.

A graphics card is a number (`nvidia 2684`). To see its name, save [pci.ids](https://pci-ids.ucw.cz/) as `.local/cache/pci.ids`.

Where the lines come from: the background service's from Git at the report's commit, the pages' and the shell's from source maps, native code's from debug symbols. A release keeps the last two in `.local/symbols/<version>/<mac or windows>/`; they do not ship with the app. Without a version's directory, its page, shell and native errors keep only their compiled place. Windows native code needs LLVM (`brew install llvm`).
