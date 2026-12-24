# Endfield Pi runtime

Pinned npm package: `@earendil-works/pi-coding-agent` **1.10.0**, MIT.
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
key in that file is used); no login file of Pi, Claude or Codex is read.

Global and project extensions, context files and prompt templates are absent from
the resource loader. Without Pi's own tools (semantic work) only Endfield's exact
custom tool allowlist is active, verified against the SDK's live tool inventory.
With them (conversations), Pi's shell and file tools work in the workspace, and
Pi's built-in MCP, codemode and tool_search extensions and its Skills loader read
the user's own Pi configuration: `mcp.json` in the user's Pi agent directory
(`PI_CODING_AGENT_DIR`, else `~/.pi/agent`), Skills in its `skills/` and in
`~/.agents/skills`. While tool approval (工具审批) is on, every `mcp__*` call waits
for an approval card like bash, powershell, write and edit. Settings and native
transcripts stay in memory.

Cache warming is off. Automatic compaction is on: when the context nears the model's window,
Pi makes a model call that summarizes earlier turns, and its cost counts toward the budget.
Without a network a model call is retried until the network is back or the user stops; other
failures are retried at most three times. Product history and checkpoints rebuild the
conversation after invalidation; raw Pi transcripts are not migrated. A context
that still overflows after compaction is reported as a failure, not silently truncated.

The budget limit is enforced; there is no turn limit. Background tasks also have a deadline, while
conversation turns end at their result or a cancel. Provider catalog cost is an estimate
checked after each response. A model without catalog prices returns `cost_usd: null`;
the USD limit counts its tokens at the estimated rates of the settings, and a model on
a loopback address counts as free. API credentials reach the runner only through
a private inherited pipe, with an allowlisted child environment. No auth values
appear in the public configuration, readiness metadata, or this manifest.
