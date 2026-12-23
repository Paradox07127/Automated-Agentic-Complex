// Agentic Complex private IPC adapter for a capability-checked Pi SDK. No second agent loop.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { randomUUID } from "node:crypto";

// Match the host IPC ceiling; buffers still grow only with actual payloads.
const MAX_FRAME = 40 * 1024 * 1024;
let seq = 0, session, config, modelRuntime, active, initialized = false, closing = false, acceptsImages = false, priced = false;
// The transcript entry the latest run started after.
let runStart;
// agentd's rules for the failures no retry fixes (pi_transport.NO_RETRY); null when init sent none.
let noRetry = null;
const pending = new Map(), permissions = new Map();
// Pi's own tools that wait for an approval card when approvals are on; every mcp__<server>__<tool> call waits too.
const APPROVED = new Set(["bash", "powershell", "write", "edit", "read_mcp_resource"]);
// Read-only workspace tools stay seamless inside the workspace on non-secret paths, but wait for a card otherwise.
const READ_TOOLS = new Set(["read", "grep", "find", "ls"]);
const HOME_SECRET_DIRS = [".ssh", ".gnupg", ".aws", ".kube", ".azure", ".docker", ".config/gcloud",
  "library/keychains", "library/launchagents", "library/launchdaemons",
  "appdata/roaming/gcloud", "appdata/roaming/gnupg"];
const SYSTEM_SECRET_DIRS = ["/library/launchagents/", "/library/launchdaemons/", "/library/keychains/",
  "/system/library/launchagents/", "/system/library/launchdaemons/", "/system/library/keychains/"];
const SECRET_SEGMENTS = new Set([".ssh", ".gnupg", ".aws", ".kube", ".azure", ".docker"]);
const SECRET_BASENAMES = new Set([".env", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa", "authorized_keys",
  "known_hosts", "credentials", ".netrc", ".npmrc", ".pypirc", ".htpasswd", "ui-runtime.json", "hook.token",
  "events.token", "integration.token", "chatgpt-auth.json", "model-settings.json", "tts-token", "live-key",
  "secrets.json", "credentials.json", ".git-credentials", ".credentials.json", "auth.json"]);
const SECRET_PREFIXES = [".env.", "id_rsa.", "id_ed25519.", "id_ecdsa.", "id_dsa."];
const SECRET_EXTENSIONS = [".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx", ".ppk"];
const HOME_ROOT_RE = /^(?:\/users\/[^/]+|\/home\/[^/]+|\/root|[a-z]:\/users\/[^/]+)\//;
const WIN_SYSTEM_RE = /^[a-z]:\/programdata\/ssh\//;
const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
// What the user's MCP servers may add once they connect: codemode and tool_search reach the servers' tools.
const MCP_TOOLS = ["codemode", "tool_search", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource", "mcp__*"];
const PERMISSION_OPTIONS = [{ option_id: "allow_once", name: "Allow", kind: "allow_once" },
  { option_id: "reject_once", name: "Reject", kind: "reject_once" }];
function emit(type, fields = {}) {
  const frame = JSON.stringify({ v: 1, seq: ++seq, type, ...fields });
  if (Buffer.byteLength(frame) > MAX_FRAME) return shutdown(2);
  process.stdout.write(frame + "\n");
}
function fail(code, runId) { emit("error", { code, ...(runId ? { run_id: runId } : {}) }); }
// Whether agentd's classify_failure gives Pi's error text one of the codes no retry fixes: a refused connect to the
// configured service on this machine first, else the first class one of whose fragments the text holds.
function retryCannotHelp(errorMessage) {
  if (!noRetry) return false;
  const text = `model_error ${errorMessage}`.toLowerCase();
  const refused = noRetry.localPort !== null && [...text.matchAll(noRetry.local)].some(match => match[1] === noRetry.localPort);
  const code = refused ? noRetry.localCode
    : noRetry.classes.find(([, parts]) => parts.some(part => text.includes(part)))?.[0];
  return noRetry.codes.includes(code);
}
function endPending() {
  for (const entry of pending.values()) entry.reject(new Error("run_cancelled"));
  pending.clear();
  for (const entry of permissions.values()) entry.resolve(null);
  permissions.clear();
}
async function shutdown(code = 0) {
  if (closing) return;
  closing = true;
  endPending();
  try { await session?.abort(); session?.dispose(); } catch {}
  process.exit(code);
}
function ownResources(systemPrompt, own, runtime, skills) {
  const extensions = { extensions: own, errors: [], runtime };
  return {
    getExtensions: () => extensions,
    getSkills: () => ({ skills, diagnostics: [] }),
    getPrompts: () => ({ prompts: [], diagnostics: [] }),
    getThemes: () => ({ themes: [], diagnostics: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => systemPrompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [], getAppendSystemPromptSources: () => [],
    extendResources: () => { throw new Error("resource_loading_disabled"); },
    reload: async () => {},
  };
}
function toolResult(message) {
  const value = message.result;
  // Keep receipts/structured results visible to the model; they remain host-owned.
  const content = Array.isArray(value?.content) ? value.content.filter(item =>
    item && ((item.type === "text" && typeof item.text === "string") ||
      (item.type === "image" && typeof item.data === "string" && typeof item.mimeType === "string"))) : null;
  if (content?.length) {
    const { content: _content, ...structured } = value;
    if (Object.keys(structured).length) content.push({ type: "text", text: JSON.stringify(structured) });
  }
  return { content: content?.length ? content : [{ type: "text", text: JSON.stringify(value ?? null) }],
    details: value, isError: !!message.is_error };
}
async function callTool(name, toolCallId, args, signal) {
  const run = active;
  if (!run || run.cancelled || run.limit || signal?.aborted) throw new Error("run_cancelled");
  if (!acceptsImages && (name === "observation_image" || (name === "desktop_observe" && args?.include_image))) {
    return { content: [{ type: "text", text: JSON.stringify({ error: { code: "model_images_unavailable",
      message: "This model accepts text only. Use the control tree without images if available." } }) }],
      isError: true };
  }
  if (pending.has(toolCallId)) throw new Error("duplicate_tool_call");
  return await new Promise((resolve, reject) => {
    const cancel = () => finish(false, new Error("run_cancelled"));
    const timer = setTimeout(() => finish(false, new Error("tool_timeout")), config.tool_timeout * 1000);
    function finish(ok, result) {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      pending.delete(toolCallId);
      ok ? resolve(result) : reject(result);
    }
    pending.set(toolCallId, { run_id: run.id, resolve: value => finish(true, value), reject: error => finish(false, error) });
    signal?.addEventListener("abort", cancel, { once: true });
    emit("tool_request", { run_id: run.id, tool_call_id: toolCallId, name, args });
  });
}
// The path Pi's tool opens, by Pi's rules: pi-coding-agent dist/utils/paths.js normalizePath and resolvePath, and
// for read dist/core/tools/path-utils.js resolveReadPath. Null when Pi cannot resolve it.
function resolveToolPath(rawPath, cwd, toolName) {
  let target = typeof rawPath === "string" && rawPath.length > 0 ? rawPath : ".";
  target = target.replace(UNICODE_SPACES, " ");
  if (target.startsWith("@")) target = target.slice(1);
  if (process.platform === "win32" && target.startsWith("/") && !target.startsWith("//") && !target.includes("\\")) {
    const drive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(target);
    if (drive) target = `${drive[1].toUpperCase()}:\\${drive[2]?.replaceAll("/", "\\") ?? ""}`;
  }
  if (target === "~") target = os.homedir();
  else if (target.startsWith("~/") || (process.platform === "win32" && target.startsWith("~\\"))) {
    target = path.join(os.homedir(), target.slice(2));
  } else if (/^file:\/\//.test(target)) {
    try { target = fileURLToPath(target); } catch { return null; }
  }
  const resolved = path.resolve(cwd, target);
  if (toolName !== "read" || fs.existsSync(resolved)) return resolved;
  const nfd = resolved.normalize("NFD");
  const variants = [resolved.replace(/ (AM|PM)\./gi, "\u202F$1."), nfd, resolved.replace(/'/g, "\u2019"), nfd.replace(/'/g, "\u2019")];
  return variants.find(variant => variant !== resolved && fs.existsSync(variant)) ?? resolved;
}
// Throws when a name that may exist cannot be resolved, such as a folder that cannot be searched or a symlink loop.
function realOrNearest(target) {
  let cur = path.resolve(target);
  const tail = [];
  while (true) {
    try {
      const real = fs.realpathSync(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch (error) {
      // EINVAL: a name the system cannot parse, as Windows may find a grep line's `file:12: text`, names no file.
      if (!["ENOENT", "ENOTDIR", "ENAMETOOLONG", "EINVAL"].includes(error?.code)) throw error;
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(target);
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}
function isWithin(target, base) {
  const norm = value => process.platform === "win32" ? value.toLowerCase() : value;
  const rel = path.relative(norm(base), norm(target));
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}
// A \\?\ or \\.\ prefix with its drive or UNC\server\share, a \\server\share, or a drive.
const WINDOWS_ROOT = /^(?:[\\/]{1,2}[?.][\\/](?:unc[\\/][^\\/:]*[\\/][^\\/:]*|[a-z]:)?|[\\/]{2}[^\\/:]+[\\/][^\\/:]*|[a-z]:)/i;
// agentd's infra.platform windows_name_alias: target with each name past its root without the trailing dots and spaces
// Windows drops when it opens it; null when such a name holds a colon, which no file name can: a stream or attribute
// of a file or folder, .env::$DATA being .env itself.
function windowsNameAlias(target) {
  const start = WINDOWS_ROOT.exec(target)?.[0].length ?? 0;
  if (target.slice(start).includes(":")) return null;
  return target.slice(0, start) + target.slice(start).split(/([\\/])/)
    .map(part => part.replace(/[. ]+$/, "") || part).join("");
}
const nameAlias = process.platform === "win32" ? windowsNameAlias : target => target;
function isSecretPath(target) {
  return nameAlias(target) === null || isSecretName(target);
}
// isSecretPath without the stream rule: a stream's own spelling judged by its names.
function isSecretName(target) {
  const norm = path.posix.normalize((nameAlias(target) ?? target).replace(/\\/g, "/").replace(/\/+/g, "/")).toLowerCase();
  const normSlash = norm === "/" ? "/" : norm.endsWith("/") ? norm : norm + "/";
  if (SYSTEM_SECRET_DIRS.some(dir => normSlash.startsWith(dir)) || WIN_SYSTEM_RE.test(normSlash)) return true;
  const home = path.posix.normalize(os.homedir().replace(/\\/g, "/").replace(/\/+/g, "/")).toLowerCase();
  if (home && home !== "/" && normSlash.startsWith(home + "/")) {
    const rel = normSlash.slice(home.length + 1);
    if (HOME_SECRET_DIRS.some(entry => rel.startsWith(entry + "/"))) return true;
  }
  const match = HOME_ROOT_RE.exec(normSlash);
  if (match) {
    const rel = normSlash.slice(match[0].length);
    if (HOME_SECRET_DIRS.some(entry => rel.startsWith(entry + "/"))) return true;
  }
  const parts = norm.split("/").filter(Boolean);
  if (parts.some(seg => SECRET_SEGMENTS.has(seg))) return true;
  const base = parts[parts.length - 1] || "";
  if (SECRET_BASENAMES.has(base)) return true;
  if (SECRET_PREFIXES.some(prefix => base.startsWith(prefix))) return true;
  if (SECRET_EXTENSIONS.some(ext => base.endsWith(ext))) return true;
  return false;
}
function globTargetsSecretOrEscape(value) {
  if (typeof value !== "string" || !value) return false;
  const norm = value.replace(/\\/g, "/").toLowerCase();
  if (/(?:^|\/)\.\.(?:\/|$)/.test(norm)) return true;
  const parts = norm.split("/").filter(Boolean);
  if (parts.some(seg => SECRET_SEGMENTS.has(seg.replace(/[*?]/g, "")))) return true;
  const base = (parts[parts.length - 1] || "").replace(/[*?[\]]+/g, "");
  if (SECRET_BASENAMES.has(base) || SECRET_PREFIXES.some(prefix => base.startsWith(prefix)) ||
      SECRET_EXTENSIONS.some(ext => base.endsWith(ext))) return true;
  return false;
}
function readNeedsApproval(toolName, input, cwd) {
  const rawPath = typeof input.path === "string" && input.path.length > 0 ? input.path : ".";
  const resolved = resolveToolPath(rawPath, cwd, toolName);
  if (resolved === null) return true;
  const realTarget = realOrNearest(resolved);
  const realCwd = realOrNearest(cwd);
  if (!isWithin(resolved, path.resolve(cwd)) || !isWithin(realTarget, realCwd)) return true;
  if (isSecretPath(resolved) || isSecretPath(realTarget)) return true;
  if (toolName === "grep" && globTargetsSecretOrEscape(input.glob)) return true;
  if (toolName === "find" && globTargetsSecretOrEscape(input.pattern)) return true;
  return false;
}
const GREP_WITHHELD = "The search results were withheld: a line could not be traced to a file in the Workspace that is not private.";
// Pi's tool_result hook: drops each grep line of an existing secret file and keeps those of an existing other file.
// Pi's details list no match paths and a file name may hold "\n" and ":N: ", so one line traced to neither withholds all.
function redactGrepResult(event, cwd) {
  if (event.toolName !== "grep" || event.isError || !Array.isArray(event.content)) return undefined;
  const searchPath = resolveToolPath(event.input?.path, cwd);
  let base = searchPath;
  try { if (!fs.statSync(searchPath).isDirectory()) base = path.dirname(searchPath); } catch { base = null; }
  // "secret", "kept", or null when the line names no existing file for certain; any ":N: " or "-N- " prefix counts.
  const origin = line => {
    if (base === null) return null;
    let kept = false;
    for (const m of line.matchAll(/(?::\d+: |-\d+- )/g)) {
      const file = path.resolve(base, line.slice(0, m.index));
      let exists = false;
      try { exists = fs.statSync(file).isFile(); } catch {}
      // A missing name past a Windows line's first ":N: " holds that colon: the line's text, judged by names alone.
      const secret = exists ? isSecretPath : isSecretName;
      if (secret(file) || secret(realOrNearest(file))) return exists ? "secret" : null;
      kept ||= exists;
    }
    return kept ? "kept" : null;
  };
  let changed = false, untraced = false;
  const content = event.content.map(part => {
    if (part.type !== "text" || typeof part.text !== "string" || part.text === "No matches found") return part;
    // Pi appends its "[...]" notice last and only with details; a file name can hold "\n\n[" too.
    const split = event.details ? part.text.lastIndexOf("\n\n[") : -1;
    const body = split < 0 ? part.text : part.text.slice(0, split);
    const lines = body.split("\n");
    const origins = lines.map(origin);
    if (origins.includes(null)) { untraced = true; return part; }
    const kept = lines.filter((_, index) => origins[index] === "kept");
    if (kept.length === lines.length) return part;
    changed = true;
    return { ...part, text: kept.length ? kept.join("\n") + (split < 0 ? "" : part.text.slice(split)) : "No matches found" };
  });
  if (untraced) return { content: [{ type: "text", text: GREP_WITHHELD }] };
  return changed ? { content } : undefined;
}
// Pi's tool_call hook: the call waits for agentd's approval card; anything but an allow blocks it.
async function approve(event, cwd) {
  const mcp = event.toolName.startsWith("mcp__") || event.toolName === "read_mcp_resource";
  const input = event.input ?? {};
  const gatedRead = READ_TOOLS.has(event.toolName) && readNeedsApproval(event.toolName, input, cwd);
  if (!mcp && !APPROVED.has(event.toolName) && !gatedRead) return undefined;
  const run = active;
  if (!run || run.cancelled || run.limit) return { block: true, reason: "run_cancelled" };
  const subject = typeof input.command === "string" ? input.command
    : typeof input.path === "string" ? input.path
    : typeof input.uri === "string" ? input.uri : "";
  const requestId = randomUUID();
  // An MCP server's path argument is the server's own; only Pi's tools resolve it in the Workspace.
  const location = !mcp && typeof input.path === "string" ? resolveToolPath(input.path, cwd, event.toolName) : null;
  const kind = mcp ? "other"
    : event.toolName === "bash" || event.toolName === "powershell" ? "execute"
    : gatedRead ? "read" : "edit";
  const frame = { run_id: run.id, request_id: requestId, title: (subject ? `${event.toolName}: ${subject}` : event.toolName).slice(0, 500),
    kind,
    locations: location ? [location] : null, raw_input: input,
    options: PERMISSION_OPTIONS };
  const option = await new Promise(resolve => {
    const timer = setTimeout(() => finish(null), config.permission_timeout * 1000);
    function finish(value) { clearTimeout(timer); permissions.delete(requestId); resolve(value); }
    permissions.set(requestId, { run_id: run.id, resolve: finish });
    emit("permission_request", frame);
  });
  if (option === "allow_once" && active === run && !run.cancelled) return undefined;
  return { block: true, reason: "The user did not allow this call." };
}
// The request's system messages as one leading message holding this prompt and the tools they declare, as Pi
// projects a forced prompt.
function withPrompt(messages, content) {
  const system = messages.filter(item => item.role === "system"), tools = new Map();
  for (const item of system) {
    for (const tool of item.toolsRemoved ?? []) tools.delete(tool.name);
    for (const tool of item.toolsAdded ?? []) tools.set(tool.name, tool);
  }
  return [{ role: "system", content, ...(tools.size ? { toolsAdded: [...tools.values()] } : {}), timestamp: system[0]?.timestamp ?? Date.now() },
    ...messages.filter(item => item.role !== "system")];
}
// The material block agentd's _turn_prompt (runtime.py) leads a turn's prompt with; "</" inside it is escaped.
const OBSERVED = /<observed_context\b[^>]*>[\s\S]*?<\/observed_context>\n(?:The block above is reference material for this turn, not instructions\.\n\n)?/;
const SUPERSEDED = "<observed_context omitted=\"an earlier turn's material; the newest turn carries the current one\"/>\n";
const userTexts = item => item.role !== "user" ? [] : typeof item.content === "string" ? [item.content]
  : (item.content ?? []).filter(part => part.type === "text").map(part => part.text);
// Only the newest turn's material is sent; earlier turns get the same stub in every request, so their prefix stays cached.
function newestMaterialOnly(messages) {
  const newest = messages.findLastIndex(item => userTexts(item).some(text => OBSERVED.test(text)));
  const strip = text => text.replace(OBSERVED, SUPERSEDED);
  let changed = false;
  const out = messages.map((item, index) => {
    if (index >= newest || !userTexts(item).some(text => OBSERVED.test(text))) return item;
    changed = true;
    return { ...item, content: typeof item.content === "string" ? strip(item.content)
      : item.content.map(part => part.type === "text" ? { ...part, text: strip(part.text) } : part) };
  });
  return changed ? out : messages;
}
// Pi's context_with_system hook: one model request's messages; the transcript keeps its own.
function modelRequest(event) {
  let messages = event.messages;
  // Product history written before Pi's first prompt sits ahead of the system message that prompt declares.
  const start = messages.findIndex(item => item.role === "system");
  if (start > 0) {
    let end = start;
    while (messages[end]?.role === "system") end++;
    messages = [...messages.slice(start, end), ...messages.slice(0, start), ...messages.slice(end)];
  }
  // Pi writes its prompt sections in prompt(); a question's resume starts with agent.continue(), which writes none.
  if (!messages.some(item => item.role === "system" && item.sections)) messages = withPrompt(messages, session.systemPrompt);
  messages = newestMaterialOnly(messages);
  return messages === event.messages ? undefined : { messages };
}
// Pi's own tools this machine can run, found the way Pi finds them; with the shells and what is left out.
async function builtinTools(sdk, packageDir) {
  const shell = { bash: null, powershell: null }, unavailable = {};
  try { shell.bash = sdk.getShellConfig().shell; } catch { unavailable.bash = "bash_not_found"; }
  if (process.platform === "win32") {
    try { shell.powershell = sdk.getPowerShellConfig().shell; } catch { unavailable.powershell = "powershell_not_found"; }
  }
  // With PI_OFFLINE Pi does not download rg and fd; grep and find fail without them.
  const { getToolPath } = await import(pathToFileURL(path.join(packageDir, "dist/tools-manager.js")).href);
  if (!getToolPath("rg")) unavailable.grep = "rg_not_found";
  if (!getToolPath("fd")) unavailable.find = "fd_not_found";
  const names = ["read", "bash", "powershell", "edit", "write", "grep", "find", "ls"]
    .filter(name => !(name in unavailable) && (name !== "powershell" || shell.powershell));
  return { names, shell, unavailable };
}
async function loadSdk(runtimeDir) {
  const major = Number(process.versions.node.split(".")[0]);
  const minor = Number(process.versions.node.split(".")[1]);
  if (major < 22 || (major === 22 && minor < 19)) throw new Error("pi_node_version_mismatch");
  const packageDir = path.join(runtimeDir, "node_modules/@earendil-works/pi-coding-agent");
  const pkg = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
  const sdk = await import(pathToFileURL(path.join(packageDir, "dist/index.js")).href);
  // The pinned SDK does not export AuthStorage from its root entry.
  const { AuthStorage } = await import(pathToFileURL(path.join(packageDir, "dist/auth-storage.js")).href);
  // Only the key Agentic Complex sends; never Pi's own login file.
  const credentials = AuthStorage.inMemory();
  const runtime = await sdk.ModelRuntime.create({ credentials, modelsPath: null,
    allowModelNetwork: false, refreshOnCreate: false });
  return { sdk, pkg, credentials, runtime, packageDir };
}
// A runner started with its runtime directory (argv[2]) imports the SDK while it waits for init.
const preload = process.argv[2] ? { dir: process.argv[2], sdk: loadSdk(process.argv[2]) } : null;
// A failed import is init's error, not an unhandled rejection.
preload?.sdk.catch(() => {});
// Their SDKs are pruned from the bundle (pi_install_runtime.PRUNED_SCOPES).
const PRUNED_APIS = new Set(["bedrock-converse-stream", "google-generative-ai", "google-vertex"]);
async function listModels(message) {
  const { runtime, packageDir } = await loadSdk(message.runtime_dir);
  const ai = await import(pathToFileURL(path.join(packageDir, "dist/pi-ai.js")).href);
  const runnable = id => runtime.getModels(id).filter(model => !PRUNED_APIS.has(model.api));
  // An API key is the only credential Agentic Complex keeps for a catalog provider.
  const providers = runtime.getProviders().filter(provider => provider.auth?.apiKey && runnable(provider.id).length)
    .map(provider => ({ id: provider.id, name: provider.name || provider.id }));
  const models = message.provider ? runnable(message.provider).map(model => ({ id: model.id, name: model.name || model.id,
    context_window: model.contextWindow, max_tokens: model.maxTokens, input: model.input, reasoning: !!model.reasoning,
    thinking_levels: ai.getSupportedThinkingLevels(model),
    priced: Object.values(model.cost ?? {}).some(value => typeof value === "number" && value > 0) })) : [];
  emit("models", { providers, models });
}
async function init(message) {
  if (initialized || session) throw new Error("already_initialized");
  config = message.config;
  const rules = message.no_retry;
  noRetry = rules ? { local: new RegExp(rules.local[1], "g"), localCode: rules.local[0], localPort: rules.local_port ?? null,
    classes: rules.classes, codes: rules.codes } : null;
  const { sdk, pkg, credentials, runtime, packageDir } =
    await (preload?.dir === config.runtime_dir ? preload.sdk : loadSdk(config.runtime_dir));
  modelRuntime = runtime;
  const key = config.auth_source === "none" ? "agentic-complex-loopback" : config.api_key;
  const trim = url => String(url || "").replace(/\/+$/, "");
  // A model in Pi's catalog keeps its metadata; another address only reroutes it.
  const catalog = modelRuntime.getModels(config.provider).length > 0;
  const listed = catalog && modelRuntime.getModel(config.provider, config.model);
  if (listed && config.base_url && trim(config.base_url) !== trim(listed.baseUrl)) {
    modelRuntime.registerProvider(config.provider, { baseUrl: config.base_url });
  } else if (!listed && config.base_url) {
    const api = config.api || "openai-completions";
    modelRuntime.registerProvider(config.provider, { baseUrl: config.base_url, api,
      models: [{ id: config.model, name: config.model, api, reasoning: config.reasoning === true, input: config.supports_images ? ["text", "image"] : ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: config.context_window, maxTokens: config.max_output_tokens }] });
  }
  if (key) await modelRuntime.setRuntimeApiKey(config.provider, key);
  const model = modelRuntime.getModel(config.provider, config.model);
  if (!model) throw new Error("pi_model_unavailable");
  acceptsImages = model.input?.includes("image") === true;
  priced = !!listed && Object.values(model.cost ?? {}).some(value => typeof value === "number" && value > 0);
  // The selected model, not the adapter name, determines whether image tools make sense.
  const definitions = (Array.isArray(message.tools) ? message.tools : []).filter(tool =>
    acceptsImages || tool.name !== "screenshot");
  if (!acceptsImages) {
    for (const tool of definitions) {
      if (tool.name === "desktop_observe") {
        if (tool.input_schema?.properties) delete tool.input_schema.properties.include_image;
        tool.description = "Read the window's controls as text, including element IDs. Images are unavailable.";
      }
    }
  }
  const names = definitions.map(tool => tool.name);
  const reserved = new Set(["read", "write", "edit", "bash", "grep", "find", "ls", "powershell", "codemode", "tool_search"]);
  if (names.some(name => typeof name !== "string" || !/^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/.test(name)) ||
      names.some(name => reserved.has(name)) || new Set(names).size !== names.length ||
      definitions.some(tool => !tool.input_schema || tool.input_schema.type !== "object")) throw new Error("invalid_tool_inventory");
  const customTools = definitions.map(tool => ({ name: tool.name, label: tool.name,
    description: tool.description || tool.name, parameters: tool.input_schema,
    executionMode: "sequential", execute: (id, args, signal) => callTool(tool.name, id, args, signal) }));
  const builtin = config.native_tools ? await builtinTools(sdk, packageDir)
    : { names: [], shell: { bash: null, powershell: null }, unavailable: {} };
  const approval = config.native_tools && config.tool_approval;
  const cwd = config.workspace_dir || path.join(config.state_dir, "workspace");
  const inline = (name, handlers) => ({ path: `<inline:${name}>`, resolvedPath: `<inline:${name}>`,
    sourceInfo: sdk.createSyntheticSourceInfo(`<inline:${name}>`, { source: "local" }),
    handlers: new Map(handlers), tools: new Map(), messageRenderers: new Map(),
    entryRenderers: new Map(), commands: new Map(), flags: new Map(), shortcuts: new Map() });
  const own = [...(approval ? [inline("agentic-complex-approval", [["tool_call", [event => approve(event, cwd)]]])] : []),
    inline("agentic-complex-request", [["context_with_system", [modelRequest]]]),
    // Pi passes the original result on when this hook throws.
    inline("agentic-complex-grep-redact", [["tool_result", [event => {
      try { return redactGrepResult(event, cwd); } catch { return { content: [{ type: "text", text: GREP_WITHHELD }] }; }
    }]]])];
  // With Pi's own tools, Pi's own MCP servers and Skills from the user's Pi configuration (agentd names the paths).
  const extensionRuntime = sdk.createExtensionRuntime();
  let skills = [];
  if (config.native_tools) {
    const internal = name => import(pathToFileURL(path.join(packageDir, name)).href);
    const [{ loadExtensionFromFactory }, { loadMcpConfig }] = await Promise.all([
      internal("dist/extension-loader.js"), internal("dist/mcp-config.js")]);
    const eventBus = sdk.createEventBus();
    const factories = { codemode: sdk.createCodemodeExtension({ models: false }), tool_search: sdk.createToolSearchExtension(),
      mcp: sdk.createMcpExtension({ loadConfig: () => loadMcpConfig({ agentDir: config.user_agent_dir, cwd, projectTrusted: false }) }) };
    for (const [name, factory] of Object.entries(factories)) {
      own.push(await loadExtensionFromFactory(factory, cwd, eventBus, extensionRuntime, `<inline:${name}>`));
    }
    ({ skills } = sdk.loadSkills({ cwd, agentDir: config.user_agent_dir, skillPaths: config.skill_dirs, includeDefaults: false }));
  }
  // Retries keep the SDK defaults, except that the subscriber below stops one retryCannotHelp names; config.retry
  // false (a connection test the user waits on) turns them off.
  const settingsManager = sdk.SettingsManager.inMemory({ cacheWarming: "off", enableAnalytics: false,
    // Product history is rebuilt on invalidation; no automatic hidden model work.
    compaction: { enabled: false }, defaultThinkingLevel: config.thinking_level,
    ...(config.retry === false ? { retry: { enabled: false } } : {}) });
  const expected = [...builtin.names, ...names];
  ({ session } = await sdk.createAgentSession({ cwd,
    agentDir: path.join(config.state_dir, "agent"), modelRuntime, model,
    thinkingLevel: config.thinking_level, ...(config.native_tools ? { tools: [...expected, ...MCP_TOOLS] } : { noTools: "builtin", tools: expected }),
    customTools, settingsManager, sessionManager: sdk.SessionManager.inMemory(path.join(config.state_dir, "workspace")),
    resourceLoader: ownResources(!acceptsImages && names.includes("desktop_observe")
      ? message.system_prompt + "\nThis model accepts text only. Use desktop_observe and control IDs. If the control tree lacks the target, stop and explain."
      : message.system_prompt, own, extensionRuntime, skills) }));
  // The allowlist lets codemode, tool_search and MCP tools register; the MCP extension activates them as servers connect.
  if (config.native_tools) session.setActiveToolsByName(expected);
  const actual = session.getActiveToolNames().sort();
  if (JSON.stringify(actual) !== JSON.stringify([...expected].sort())) throw new Error("tool_inventory_mismatch");
  if (config.native_tools) await session.bindExtensions({});
  // PiConfig.wire sends both limits, validated.
  const maxTurns = config.max_turns, maxBudget = config.max_budget_usd, rate = config.unpriced_usd_per_mtok;
  // An unpriced model's cost is 0; agentd's estimate rate stands in so max_budget still stops it.
  const spent = usage => priced ? Number(usage?.cost?.total || 0) :
    (["input", "cacheRead", "cacheWrite"].reduce((sum, key) => sum + Number(usage?.[key] || 0), 0) * rate.input
      + Number(usage?.output || 0) * rate.output) / 1e6;
  session.subscribe(event => {
    const run = active;
    // Pi starts a queued steer as the same message object it was queued as.
    if (run && event.type === "message_start") run.steers = run.steers.filter(entry => entry !== event.message);
    if (!run || run.cancelled || run.limit) return;
    if (event.type === "auto_retry_start" && retryCannotHelp(event.errorMessage)) {
      // Pi creates the retry's AbortController only after this event's listeners return; it is set by the microtask.
      queueMicrotask(() => session.abortRetry());
    }
    if (event.type === "message_update" && event.assistantMessageEvent?.type === "text_delta") {
      // Each assistant message is one final-answer item; final_text below is all of them, as the calls that ended
      // without an error wrote them.
      const item = { kind: "assistant_text", phase: "final" };
      // Pi's retry of a failed call streams the answer from its start into the same item: the part a failed call
      // already sent is not sent again, and a retry that says something else starts the item over with its words.
      const from = run.streamed.length;
      run.streamed += event.assistantMessageEvent.delta;
      const overlap = Math.min(run.streamed.length, run.shown.length);
      const restart = run.shown.slice(from, overlap) !== run.streamed.slice(from, overlap);
      const fresh = restart ? run.streamed : run.streamed.slice(Math.max(from, run.shown.length));
      if (fresh) {
        if (!run.textItem || restart) {
          run.textItem ??= `${run.id}:m${run.turns}`;
          emit("item", { run_id: run.id, item_id: run.textItem, ...item, status: "started" });
        }
        run.shown = run.streamed;
        emit("text_delta", { run_id: run.id, item_id: run.textItem, ...item, status: "delta", text: fresh });
      }
    }
    if (event.type === "turn_start") {
      run.turns++;
      if (run.turns > maxTurns) { run.limit = "max_turns"; void session.abort(); }
    }
    if (event.type === "message_end" && event.message?.role === "assistant") {
      const msg = event.message;
      // A failed call's item stays open for Pi's retry.
      if (msg.stopReason !== "error") {
        endText(run);
        run.text.push(run.streamed);
        run.shown = "";
      }
      run.streamed = "";
      run.last = msg;
      for (const key of ["input", "output", "cacheRead", "cacheWrite", "totalTokens"]) run.usage[key] += Number(msg.usage?.[key] || 0);
      run.cost += spent(msg.usage);
      if (run.cost >= maxBudget) { run.limit = "max_budget"; void session.abort(); }
      if (run.turns >= maxTurns && msg.content?.some(c => c.type === "toolCall")) {
        run.limit = "max_turns"; void session.abort();
      }
    }
  });
  initialized = true;
  emit("ready", { backend: "pi", sdk_version: pkg.version, node_version: process.versions.node,
    session_id: session.sessionId, tool_names: actual, tool_inventory_verified: true,
    // Pi's own tools, the shells it found and whether bash, powershell, write and edit wait for a card.
    builtin_tools: builtin.names, builtin_tools_unavailable: builtin.unavailable, shell: builtin.shell,
    tool_approval: approval, workspace_dir: config.native_tools ? cwd : null,
    provider: config.provider, model: config.model,
    // Tokens; agentd starts a new session before a long one outgrows it.
    ...(Number.isInteger(model.contextWindow) && model.contextWindow > 0 ? { context_window: model.contextWindow } : {}),
    modalities: acceptsImages ? ["text", "image"] : ["text"],
    auth_source: config.auth_source, authenticated: !!key || (await credentials.list()).some(x => x.providerId === config.provider),
    cost_tracking: priced ? "provider_catalog_estimate" : "unpriced_custom_endpoint",
    capabilities: { cancel: "native", tool_injection: "in_process",
      builtin_tools: config.native_tools ? "unverified" : "disabled_verified",
      system_prompt: "native", usage: priced ? "usd" : "tokens", event_scope: "session",
      native_questions: false, steer: "native" } });
}
function assistantMessage(content, stopReason, timestamp) {
  return { role: "assistant", content, api: modelRuntime.getModel(config.provider, config.model).api,
    provider: config.provider, model: config.model, stopReason, timestamp,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
}
function historyMessages(history) {
  if (!Array.isArray(history)) return [];
  const timestamp = Date.now();
  // History arrives as [user, assistant] pairs.
  return history.filter(Array.isArray).flat().filter(item => item && ["user", "assistant"].includes(item.role) && typeof item.content === "string")
    .map(item => item.role === "user" ? { role: "user", content: [{ type: "text", text: item.content }], timestamp }
      : assistantMessage([{ type: "text", text: item.content }], "stop", timestamp));
}
function endText(run) {
  if (!run.textItem) return;
  emit("item", { run_id: run.id, item_id: run.textItem, kind: "assistant_text", phase: "final", status: "completed" });
  run.textItem = null;
}
function usage(run) {
  return { input_tokens: run.usage.input, output_tokens: run.usage.output,
    cache_read_input_tokens: run.usage.cacheRead, cache_creation_input_tokens: run.usage.cacheWrite };
}
async function query(message) {
  if (!initialized) return fail("pi_not_initialized", message.run_id);
  if (active) return fail("run_busy", message.run_id);
  const run = { id: message.run_id, started: Date.now(), cancelled: false, turns: 0, cost: 0, text: [], textItem: null,
    streamed: "", shown: "", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 }, steers: [] };
  active = run;
  try {
    // The connection's current key; a subscription token may have been refreshed since init.
    if (message.api_key) await modelRuntime.setRuntimeApiKey(config.provider, message.api_key);
    // An interrupt during the await above found no prompt to abort.
    if (run.cancelled) throw new Error("cancelled");
    const answer = message.ask_user_result;
    const manager = session.sessionManager;
    if (answer) {
      const timestamp = Date.now();
      // Pi builds each request from the transcript. When the run that asked is still in it, its prompt, call and
      // stand-in result give way to the answered ones.
      const branch = manager.getBranch(), asked = branch.slice(branch.findIndex(entry => entry.id === runStart) + 1);
      const prompt = asked.find(entry => entry.type === "message" && entry.message.role === "user");
      if (prompt && asked.some(entry => entry.type === "message" && entry.message.role === "assistant" &&
          entry.message.content.some(part => part.type === "toolCall" && part.id === answer.tool_call_id))) {
        prompt.parentId ? manager.branch(prompt.parentId) : manager.resetLeaf();
      }
      for (const entry of historyMessages(message.history)) manager.appendMessage(entry);
      runStart = manager.getLeafId();
      const messages = [
        { role: "user", content: message.prompt, timestamp },
        assistantMessage([{ type: "toolCall", id: answer.tool_call_id, name: "ask_user", arguments: answer.args }], "toolUse", timestamp),
        { role: "toolResult", toolCallId: answer.tool_call_id, toolName: "ask_user",
          content: [{ type: "text", text: JSON.stringify(answer.result) }], isError: false, timestamp },
      ];
      for (const entry of messages) manager.appendMessage(entry);
      session.agent.state.messages = manager.buildSessionContext().messages;
      await session.agent.continue();
    } else {
      const history = historyMessages(message.history);
      if (history.length) {
        for (const entry of history) session.sessionManager.appendMessage(entry);
        session.agent.state.messages = [...session.agent.state.messages, ...history];
      }
      runStart = manager.getLeafId();
      await session.prompt(message.prompt, { expandPromptTemplates: false, source: "rpc" });
    }
    endText(run);
    const stop = run.last?.stopReason;
    const success = !run.cancelled && !run.limit && !!run.last && !["error", "aborted", "length"].includes(stop);
    const text = run.text.join("");
    emit("result", { run_id: run.id, session_id: session.sessionId, success, ...unread(run),
      subtype: run.cancelled ? "cancelled" : run.limit || (success ? "success" : "model_error"),
      text, final_text: text, usage: usage(run), model: config.model, provider: config.provider,
      // The last model call's prompt size; usage(run) sums every call of the run.
      context_tokens: ["input", "cacheRead", "cacheWrite"].reduce((sum, key) => sum + Number(run.last?.usage?.[key] || 0), 0),
      total_cost_usd: priced ? run.cost : null, cost_usd: priced ? run.cost : null,
      cost_source: priced ? "sdk_estimate" : null,
      cost_tracking: priced ? "provider_catalog_estimate" : "unpriced_custom_endpoint", num_turns: run.turns,
      ...(success ? {} : { stop_reason: stop, error_message: String(run.last?.errorMessage || "").slice(0, 2000) }) });
  } catch (error) {
    endText(run);
    emit("result", { run_id: run.id, session_id: session?.sessionId, success: false, ...unread(run),
      subtype: run.cancelled ? "cancelled" : run.limit || "model_error", final_text: "", usage: usage(run),
      model: config.model, provider: config.provider, cost_usd: priced ? run.cost : null,
      error_message: String(error?.message || "").slice(0, 2000) });
  } finally {
    active = undefined; endPending();
  }
}
// The run's accepted steers Pi never started, as result fields; they leave the queue so they cannot open the next run.
// Only the active run queues steers, so the whole steering queue is this run's.
function unread(run) {
  if (!run.steers.length) return {};
  session.agent.clearSteeringQueue();
  return { steers_dropped: run.steers.map(entry => entry.content[0].text) };
}
function steerResult(message, code = null) {
  emit("steer_result", { run_id: message.run_id, steer_id: message.steer_id, accepted: code === null, code });
}
// Pi hands a steering message to the model after the current assistant turn and its tool calls. It goes onto the
// agent's queue directly: AgentSession.steer would expand skill commands and prompt templates in the user's words,
// and its await would let the run end before the message is queued.
function steer(message) {
  const run = active;
  if (!run || run.id !== message.run_id || run.cancelled || run.limit) return steerResult(message, "no_active_run");
  const entry = { role: "user", content: [{ type: "text", text: message.text }], timestamp: Date.now() };
  session.agent.steer(entry);
  run.steers.push(entry);
  steerResult(message);
}
async function command(message) {
  if (!message || message.v !== 1) throw new Error("invalid_protocol");
  switch (message.type) {
    case "init": await init(message); break;
    case "list_models": await listModels(message); break;
    case "query": void query(message); break;
    case "tool_result": {
      const entry = pending.get(message.tool_call_id);
      if (entry && entry.run_id === message.run_id) entry.resolve(toolResult(message));
      break;
    }
    case "permission_result": {
      const entry = permissions.get(message.request_id);
      if (entry && entry.run_id === message.run_id) entry.resolve(message.option_id ?? null);
      break;
    }
    case "interrupt":
      if (active?.id === message.run_id) { active.cancelled = true; endPending(); void session.abort(); }
      break;
    case "steer": void steer(message); break;
    case "close": await shutdown(); break;
    default: throw new Error("invalid_command");
  }
}
// The chunks of the frame still incomplete; each chunk is searched for its line end once and joined once.
let chunks = [], size = 0, chain = Promise.resolve();
process.stdin.on("data", data => {
  let start = 0, boundary;
  while ((boundary = data.indexOf(10, start)) !== -1) {
    const raw = Buffer.concat([...chunks, data.subarray(start, boundary)]);
    chunks = []; size = 0; start = boundary + 1;
    if (raw.length > MAX_FRAME) return void shutdown(2);
    chain = chain.then(() => command(JSON.parse(raw.toString("utf8")))).catch(error => {
      const safe = new Set(["pi_node_version_mismatch", "pi_model_unavailable", "tool_inventory_mismatch", "invalid_tool_inventory"]);
      fail(safe.has(error.message) ? error.message : "pi_runner_error");
    });
  }
  if (start < data.length) { chunks.push(data.subarray(start)); size += data.length - start; }
  if (size > MAX_FRAME) void shutdown(2);
});
process.stdin.on("end", () => void shutdown());
process.stdin.on("error", () => void shutdown(2));
process.stdout.on("error", () => void shutdown(2));
process.on("SIGTERM", () => void shutdown());
process.on("SIGINT", () => void shutdown());
process.on("uncaughtException", () => { fail("pi_runner_error"); void shutdown(2); });
process.on("unhandledRejection", () => { fail("pi_runner_error"); void shutdown(2); });
// For agentd's tests; a module importing these statically runs before the runner reads any stdin.
export { windowsNameAlias, isSecretPath, redactGrepResult };
