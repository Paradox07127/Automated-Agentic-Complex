import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import * as helpers from "./lib.js";

const source = (await readFile(new URL("background.js", import.meta.url), "utf8")).replace(/^import .*;\n/, "");
const event = () => ({ listeners: [], addListener(f) { this.listeners.push(f); }, fire(...args) { this.listeners.forEach(f => f(...args)); } });
async function harness() {
  let now = 100000, focused = true, sent = false, delayed = null, windowDelayed = null;
  const out = [], requests = [], writes = [];
  let results = [], contentText = false;
  const tab = { id: 1, windowId: 1, url: "https://example.com/private-path?secret=1", title: "Article", active: true, audible: false };
  let policy = { type: "config", enabled: true, text_enabled: true, mode: "deny", domains: [], allow_domains: [], title_patterns: [] };
  const port = { onMessage: event(), onDisconnect: event(), postMessage(m) {
    if (m.type === "policy") queueMicrotask(() => port.onMessage.fire(policy)); else out.push(m);
  } };
  const chrome = {
    storage: { session: { get: async () => ({}), set: async data => { writes.push(structuredClone(data)); } } },
    runtime: { connectNative: () => port, onStartup: event(), onInstalled: event(), onMessage: event() },
    alarms: { create() {}, onAlarm: event() }, windows: { get: async () => windowDelayed || ({ focused, state: "normal" }), onFocusChanged: event() },
    tabs: { onActivated: event(), onUpdated: event(), onRemoved: event(), get: async () => ({ ...tab }),
      query: async () => [{ ...tab }],
      sendMessage: async (_id, message) => {
        requests.push(message);
        // Like the content script: links only while text is on for this request or its last snapshot.
        if (message.type === "results") return message.text_enabled === true || contentText ? results : [];
        contentText = message.enabled === true && message.text_enabled === true;
        if (!message.enabled) return null;
        if (delayed) return delayed;
        const result = { captured_at: now };
        if (message.text_enabled && (message.force_text || !sent)) { result.text = "First article"; sent = true; }
        return result;
      },
    },
  };
  class Clock extends Date { static now() { return now; } }
  vm.runInNewContext(source, { ...helpers, chrome, setTimeout: () => 0, clearTimeout() {}, Date: Clock, crypto: { randomUUID: () => "session" }, Map, RegExp, URL });
  const flush = async () => { for (let i = 0; i < 20; ++i) await new Promise(setImmediate); };
  const emit = (type, extra = {}) => chrome.runtime.onMessage.fire({ type, captured_at: now, ...extra }, { tab: { ...tab }, url: tab.url, frameId: 0, documentId: "D1" });
  emit("hello"); await flush();
  return { out, requests, writes, chrome, tab, port, flush, emit,
    tick: async (ms = 5000) => { now += ms; emit("sample"); await flush(); },
    focus: value => { focused = value; chrome.windows.onFocusChanged.fire(value ? 1 : -1); },
    setPolicy: p => { policy = { ...policy, ...p }; },
    delay: p => { delayed = p; }, delayWindow: p => { windowDelayed = p; },
    setResults: r => { results = r; } };
}

for (const [reason, policy] of [["disabled", { enabled: false }], ["blocked domain", { domains: ["example.com"] }],
                                 ["blocked title", { title_patterns: ["Article"] }]]) {
  test(`session storage forgets existing URLs and titles and excludes new ones when ${reason}`, async () => {
    const h = await harness();
    const stored = () => JSON.stringify(h.writes.filter(w => w.docs).at(-1)?.docs ?? {});
    assert.ok(stored().includes(h.tab.url));
    h.tab.id = 2;
    h.setPolicy(policy); await h.tick();
    assert.ok(!stored().includes(h.tab.url) && !stored().includes(h.tab.title), "previous tab still retained");
    h.tab.url += "&marker=hello";
    h.tab.title = "Article hello marker";
    h.writes.length = 0;
    h.emit("hello"); await h.flush();
    assert.ok(!JSON.stringify(h.writes).includes("marker"), "hello stored private metadata");
    h.tab.url += "&marker=sample";
    await h.tick();
    h.chrome.tabs.onRemoved.fire(1); await h.flush();
    assert.ok(!JSON.stringify(h.writes).includes("marker"), "sample stored private metadata");
  });
}

test("blur closes the foreground interval and a delayed snapshot cannot leak into the new focus", async () => {
  const h = await harness(); await h.tick();
  let release;
  h.delay(new Promise(resolve => { release = resolve; }));
  h.emit("sample"); await h.flush();
  const before = h.out.filter(m => m.type === "page").length;
  h.focus(false); await h.flush();
  assert.equal(h.out.filter(m => m.type === "heartbeat").at(-1).window_focused, false);
  release({ text: "late stale text" }); await h.flush();
  assert.equal(h.out.filter(m => m.type === "page").length, before);
  h.emit("selection", { text: "background selection" }); await h.flush();
  assert.equal(h.out.some(m => m.text === "background selection"), false);
});

test("sharing off never asks the DOM for text", async () => {
  const h = await harness(); h.setPolicy({ text_enabled: false }); await h.tick();
  assert.equal(h.requests.at(-1).text_enabled, false);
  assert.equal(h.out.some(m => m.type === "page"), false);
  h.emit("selection", { text: "secret" }); await h.flush();
  assert.equal(h.out.some(m => m.type === "selection"), false);
});

test("blacklisted pages and paused policy disable DOM sampling", async () => {
  const h = await harness();
  h.setPolicy({ domains: ["example.com"] }); await h.tick();
  assert.equal(h.requests.at(-1).enabled, false);
  h.setPolicy({ enabled: false }); await h.tick();
  assert.equal(h.requests.at(-1).enabled, false);
  assert.equal(h.out.some(m => m.type === "page"), false);
});

test("allow mode samples only allowed hosts", async () => {
  const h = await harness();
  const sampled = () => h.out.filter(m => m.type === "page").length;
  const before = sampled();
  h.setPolicy({ mode: "allow", allow_domains: [] }); await h.tick(); await h.tick();
  assert.equal(h.requests.at(-1).enabled, false);
  assert.equal(h.out.filter(m => m.type === "heartbeat").at(-1).url_host, "<hidden>");
  assert.equal(sampled(), before);
  h.setPolicy({ mode: undefined, allow_domains: ["EXAMPLE.com"], domains: ["m.example.com"], title_patterns: ["Article"] });
  await h.tick(); await h.tick();
  // A title pattern hides an allowed host's tab in allow mode too.
  assert.equal(h.requests.at(-1).enabled, false);
  assert.equal(h.out.filter(m => m.type === "heartbeat").at(-1).url_host, "<hidden>");
  assert.equal(sampled(), before);
  h.setPolicy({ title_patterns: [] }); await h.tick(); await h.tick();
  assert.equal(h.requests.at(-1).enabled, true);
  assert.equal(h.out.filter(m => m.type === "page").at(-1).url_host, "example.com");
  h.emit("selection", { text: "allowed selection" }); await h.flush();
  assert.ok(h.out.some(m => m.type === "selection" && m.text === "allowed selection"));
});

test("a title pattern JavaScript cannot compile hides every tab", async () => {
  const h = await harness();
  h.tab.title = "Documentation";
  const pages = () => h.out.filter(m => m.type === "page").length;
  const before = pages();
  h.setPolicy({ mode: "allow", allow_domains: ["example.com"], title_patterns: ["(?i)private"] }); await h.tick(); await h.tick();
  assert.equal(h.requests.at(-1).enabled, false);
  assert.equal(h.out.filter(m => m.type === "heartbeat").at(-1).url_host, "<hidden>");
  assert.equal(pages(), before);
});

test("incognito focus and subframe messages never produce text or numeric samples", async () => {
  const h = await harness(); await h.tick();
  const before = h.out.filter(m => m.type === "page" || m.type === "selection").length;
  const sender = { tab: h.tab, url: "https://embedded.example", frameId: 8, documentId: "CHILD" };
  for (const type of ["hello", "selection", "sample"]) h.chrome.runtime.onMessage.fire({ type, text: "FRAME_SECRET" }, sender);
  await h.flush();
  h.tab.incognito = true; await h.tick(); h.emit("selection", { text: "PRIVATE_SECRET" }); await h.flush();
  assert.equal(h.out.filter(m => m.type === "page" || m.type === "selection").length, before);
  assert.equal(h.out.filter(m => m.type === "heartbeat").at(-1).window_focused, false);
  assert.equal(h.out.some(m => /SECRET/.test(m.text || "")), false);
});

test("only the current visible document can receive a live browser action", async () => {
  const h = await harness();
  const reloads = [];
  h.chrome.tabs.reload = async id => { reloads.push(id); };
  h.setPolicy({ live: true });
  await h.tick();
  const heartbeat = h.out.filter(m => m.type === "heartbeat").at(-1);
  const step = { ...heartbeat, type: "navigate", action: "reload", ticket: "once" };
  h.port.onMessage.fire(step);
  await h.flush();
  assert.deepEqual(reloads, [1]);
  assert.ok(h.out.some(m => m.type === "live" && m.ticket === "once" && m.ok === true));
  h.port.onMessage.fire(step);
  await h.flush();
  assert.deepEqual(reloads, [1]);
  h.port.onMessage.fire({ ...step, ticket: "different", document_id: "replaced" });
  await h.flush();
  assert.deepEqual(h.out.filter(m => m.ticket === "different").map(m => m.ok), [false]);
  h.port.onMessage.fire({ ...step, ticket: "different" }); // Returning to the document cannot revive it.
  await h.flush();
  h.tab.incognito = true;
  h.port.onMessage.fire({ ...step, ticket: "private" });
  await h.flush();
  h.tab.incognito = false;
  h.tab.url += "#other";
  h.port.onMessage.fire({ ...step, ticket: "new-url" });
  await h.flush();
  assert.deepEqual(reloads, [1]);
  assert.ok(!h.out.some(m => ["new-url", "private"].includes(m.ticket)));
});

test("a tab switch while the window is still being read sends no action to the tab that went to the background", async () => {
  const h = await harness();
  const reloads = [];
  h.chrome.tabs.reload = async id => { reloads.push(id); };
  h.setPolicy({ live: true });
  await h.tick();
  const heartbeat = h.out.filter(m => m.type === "heartbeat").at(-1);
  let release;
  h.delayWindow(new Promise(resolve => { release = resolve; }));
  h.port.onMessage.fire({ ...heartbeat, type: "navigate", action: "reload", ticket: "switched" });
  await h.flush();
  h.tab.id = 2; h.tab.url = "https://other.example/"; h.tab.title = "Other";
  release({ focused: true, state: "normal" }); await h.flush();
  assert.deepEqual(reloads, []);
  assert.ok(!h.out.some(m => m.ticket === "switched"));
});

test("a result title is checked against the title patterns in full and sent cut to 140 characters", async () => {
  const h = await harness();
  Object.assign(h.tab, { url: "https://search.example/search?q=cats", title: "cats - Search", status: "complete" });
  h.setPolicy({ live: true, title_patterns: ["PRIVATE"] });
  await h.tick(); await h.tick();
  h.setResults([{ url: "https://a.example/", title: "a".repeat(140) + "PRIVATE".padEnd(20, "x") },
    { url: "https://b.example/", title: "b".repeat(300) }]);
  h.port.onMessage.fire({ ...h.out.filter(m => m.type === "heartbeat").at(-1), type: "navigate", inspect: "look", search: h.tab.url });
  await h.flush();
  assert.deepEqual(JSON.parse(JSON.stringify(h.out.filter(m => m.ticket === "look").map(m => m.links))), [[{ url: "https://b.example/", title: "b".repeat(140) }]]);
});
