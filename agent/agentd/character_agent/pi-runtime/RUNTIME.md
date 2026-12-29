# Endfield Pi runtime

Pinned npm package: `@earendil-works/pi-coding-agent` **1.12.0**, MIT.
Official source: https://github.com/earendil-works/pi/tree/main/packages/coding-agent
SDK reference: https://pi.dev/docs/latest/sdk
Minimum Node: **22.19.0**.

`package-lock.json` records the entire npm dependency graph with registry integrity
digests. The
install helper (`agent/agentd/character_agent/harness/pi_install_runtime.py`, which
takes an absolute `--npm` path) runs `npm ci --ignore-scripts --no-audit --no-fund`,
validates the installed package versions, and writes a manifest with the lock hash
and the original license file hashes. It then bundles the tree with the locked
build-only esbuild into `node_modules/@earendil-works/pi-coding-agent/dist/`, with
whitespace and syntax minified and names kept. `dist/index.js` exports only the names
`pi_runner.mjs` uses (`EXPORTS`); Pi's command line and interactive mode, undici, and
what loads a TypeScript extension file (jiti) are left out, so loading one fails with
`ERR_MODULE_NOT_FOUND`. Beside `dist/` stay
Pi's package.json and docs/codemode.md, which its codemode tool points the model to;
the rest of `node_modules` goes except the files Node resolves by package name
(quickjs-wasi's wasm, photon-node). Every dependency's license and notice files are
joined, under its name and version, into `THIRD-PARTY-LICENSES.txt`.

The app layout is the `harness.pi` component's `node/bin/node` (macOS) or
`node/node.exe` (Windows) and `pi-runtime/`, with a standalone Node distribution whose original
LICENSE is kept. `pi_runner.mjs` ships with the Python adapter.

The adapter uses the official `createAgentSession`, `ModelRuntime`,
`SessionManager.inMemory`, `SettingsManager.inMemory`, and custom tool APIs.
Pi's own credential store (`AuthStorage`) and a few other names come from its internal
modules, because the pinned SDK's root entry does not export them.
The app passes the provider's key itself (for a provider of the user's own `models.json`, the
key in that file is used); Pi's `auth.json` and the login files of Claude and Codex are not read.

Global and project extensions and prompt templates are absent from the resource
loader. Without Pi's own tools (semantic work) only Endfield's exact custom tool
allowlist is active, verified against the SDK's live tool inventory, and no context
file or setting of the user is read. With them (conversations and tasks), Pi's shell
and file tools work in the workspace, and Pi's built-in MCP, codemode and tool_search
extensions, its Skills and context files and its settings come from the places Pi
itself looks in: the user's Pi agent directory (`PI_CODING_AGENT_DIR`, else
`~/.pi/agent`: `settings.json`, `mcp.json`, `skills/`, `AGENTS.md`), `~/.agents/skills`,
and the workspace (`AGENTS.md` there and in the folders above it, `.pi/skills`,
`.agents/skills`). In a folder without an `AGENTS.md` Pi reads its `CLAUDE.md`.
The settings and `mcp.json` of the workspace itself are not read.
MCP servers use the sign-ins in the user's `mcp-auth.json`; Pi refreshes the tokens in
that file. The names of the servers that did not start or need a sign-in go to agentd
in an `mcp_unavailable` frame. The user's settings are copied into memory and never
written; cache warming, analytics and the retry count stay the app's. While tool
approval (工具审批) is on, every `mcp__*` call waits for an approval card like bash,
powershell, write and edit. The read-only tools ask only for a private path or one
outside the workspace, the loaded Skills' folders and Pi's own saved output. Native
transcripts stay in memory.

Without a chosen thinking level none is sent, so Pi's default (the user's setting with
Pi's own tools, else `medium`) holds. Cache warming is off. Automatic compaction is on: when the context nears the model's window,
Pi makes a model call that summarizes earlier turns, and its cost counts toward the budget.
Without a network a model call is retried until the network is back or the user stops; other
failures are retried at most three times. Product history and checkpoints rebuild the
conversation after invalidation; raw Pi transcripts are not migrated. A context
that still overflows after compaction is reported as a failure, not silently truncated.

The budget limit is enforced; there is no turn limit. Conversation turns and background tasks
have no deadline: they end at their result or a cancel. Only a run whose caller passes a
`timeout`, such as a purpose with `seconds` in `models/usage.py`, also ends at that time.
Provider catalog cost is an estimate checked after each response. A model without catalog prices returns `cost_usd: null`;
the USD limit counts its tokens at the estimated rates of `models/usage.py`, where a token
read from the cache costs a tenth of an input token, and a model on a loopback address
counts as free. A connection that is a plan (`PiConfig.plan`) costs 0 whatever the catalog
says, so no limit stops it. API credentials reach the runner only through a private
inherited pipe. A session with Pi's own tools runs in the user's home folder and
environment, without the variables that steer Node, Pi or the model SDKs (`NOT_FOR_PI`);
one without them gets a home of its own and an allowlisted environment. No auth values
appear in the public configuration, readiness metadata, or this manifest.
