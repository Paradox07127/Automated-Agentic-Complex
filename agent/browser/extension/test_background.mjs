import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
import * as helpers from "./lib.js";

const source = (await readFile(new URL("background.js", import.meta.url), "utf8")).replace(/^import .*;\n/, "");
const event = () => ({ listeners: [], addListener(f) { this.listeners.push(f); }, fire(...args) { this.listeners.forEach(f => f(...args)); } });
async function harness() {
  let now = 100000, focused = true, text = "First article", lastText = null, delayed = null, tabsDelayed = null, windowDelayed = null;
  const out = [], requests = [], writes = [];
  let asks = 0, results = [], contentText = false, timerId = 0;
  const timers = new Map();
  const tab = { id: 1, windowId: 1, url: "https://example.com/private-path?secret=1", title: "Article", active: true, audible: false };
  let tabs = [tab];
  let policy = { type: "config", enabled: true, text_enabled: true, mode: "deny", domains: [], allow_domains: [], title_patterns: [] };
  const port = { onMessage: event(), onDisconnect: event(), postMessage(m) {
    if (m.type === "policy") { ++asks; queueMicrotask(() => port.onMessage.fire(policy)); } else out.push(m);
  } };
  const chrome = {
    storage: { session: { get: async () => ({}), set: async data => { writes.push(structuredClone(data)); } } },
    runtime: { connectNative: () => port, onStartup: event(), onInstalled: event(), onMessage: event() },
    alarms: { create() {}, onAlarm: event() }, windows: { get: async () => windowDelayed || ({ focused, state: "normal" }), onFocusChanged: event() },
    tabs: { onActivated: event(), onUpdated: event(), onRemoved: event(), get: async () => ({ ...tab }),
      query: async q => q.active ? [{ ...tab }] : (tabsDelayed || tabs),
      sendMessage: async (_id, message) => {
        requests.push(message);
        // Like the content script: links only while text is on for this request or its last snapshot.
        if (message.type === "results") return message.text_enabled === true || contentText ? results : [];
        contentText = message.enabled === true && message.text_enabled === true;
        if (!message.enabled) return null;
        if (delayed) return delayed;
        const result = { captured_at: now, scroll_percent: 25, max_scroll_percent: 50, media: null };
        if (message.text_enabled && (message.force_text || text !== lastText)) { result.text = text; lastText = text; }
        return result;
      },
    },
  };
  class Clock extends Date { static now() { return now; } }
  const setTimeout = (f, ms = 0) => { timers.set(++timerId, { f, at: now + ms }); return timerId; };
  const clearTimeout = id => { timers.delete(id); };
  vm.runInNewContext(source, { ...helpers, chrome, setTimeout, clearTimeout, Date: Clock, crypto: { randomUUID: () => "session" }, Map, RegExp, URL });
  const flush = async () => { for (let i = 0; i < 20; ++i) await new Promise(setImmediate); };
  // Advances the fake clock by ms and runs each timer that falls due on the way, in order.
  const wait = async ms => {
    const end = now + ms;
    for (;;) {
      const due = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = Math.max(now, due[1].at);
      due[1].f();
      await flush();
    }
    now = end;
  };
  const emit = (type, extra = {}) => chrome.runtime.onMessage.fire({ type, captured_at: now, ...extra }, { tab: { ...tab }, url: tab.url, frameId: 0, documentId: "D1" });
  emit("hello"); await flush();
  return { out, requests, writes, chrome, tab, port, flush, emit,
    tick: async (ms = 5000) => { now += ms; emit("sample"); await flush(); },
    setText: s => { text = s; }, focus: value => { focused = value; chrome.windows.onFocusChanged.fire(value ? 1 : -1); },
    setPolicy: p => { policy = { ...policy, ...p }; }, setTabs: t => { tabs = t; },
    delay: p => { delayed = p; }, delayTabs: p => { tabsDelayed = p; }, delayWindow: p => { windowDelayed = p; },
    advance: ms => { now += ms; }, now: () => now, asks: () => asks,
    wait, pending: () => timers.size, setResults: r => { results = r; } };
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

test("dynamic text revisions and empty content replace the current page without URL/title changes", async () => {
  const h = await harness();
  assert.equal(h.out.filter(m => m.type === "page").length, 0, "wait for dwell");
  await h.tick();
  const first = h.out.find(m => m.type === "page");
  assert.equal(first.text, "First article");
  h.setText("Updated article"); await h.tick();
  let pages = h.out.filter(m => m.type === "page");
  assert.equal(pages.at(-1).revision, first.revision + 1);
  assert.equal(pages.at(-1).text, "Updated article");
  h.setText(""); await h.tick();
  pages = h.out.filter(m => m.type === "page");
  assert.equal(pages.at(-1).text, "");
  assert.equal(pages.at(-1).revision, first.revision + 2);
  assert.equal(h.out.filter(m => m.type === "heartbeat").at(-1).revision, pages.at(-1).revision);
  await h.tick();
  assert.equal(h.out.filter(m => m.type === "page").length, pages.length, "unchanged content not duplicated");
  assert.equal(JSON.stringify(h.out).includes("private-path"), false);
});

test("blur closes the foreground interval and a delayed snapshot cannot leak into the new focus", async () => {
  const h = await harness(); await h.tick();
  let release;
  h.delay(new Promise(resolve => { release = resolve; }));
  h.emit("sample"); await h.flush();
  const before = h.out.filter(m => m.type === "metrics" || m.type === "page").length;
  h.focus(false); await h.flush();
  assert.equal(h.out.filter(m => m.type === "heartbeat").at(-1).window_focused, false);
  release({ text: "late stale text", scroll_percent: 90, max_scroll_percent: 90, media: null }); await h.flush();
  assert.equal(h.out.filter(m => m.type === "metrics" || m.type === "page").length, before);
  h.emit("selection", { text: "background selection" }); await h.flush();
  assert.equal(h.out.some(m => m.text === "background selection"), false);
});

test("sharing off keeps numeric telemetry but never asks the DOM for text", async () => {
  const h = await harness(); h.setPolicy({ text_enabled: false }); await h.tick();
  assert.equal(h.requests.at(-1).text_enabled, false);
  assert.equal(h.out.some(m => m.type === "page"), false);
  assert.ok(h.out.some(m => m.type === "metrics"));
  h.emit("selection", { text: "secret" }); await h.flush();
  assert.equal(h.out.some(m => m.type === "selection"), false);
});

test("the minute alarm asks for the policy only while sharing is on", async () => {
  const h = await harness();
  const before = h.asks();
  h.chrome.alarms.onAlarm.fire({ name: "beat" }); await h.flush();
  assert.equal(h.asks(), before + 1);
  h.setPolicy({ enabled: false }); await h.tick();
  const off = h.asks();
  h.chrome.alarms.onAlarm.fire({ name: "beat" }); await h.flush();
  assert.equal(h.asks(), off);
});

test("blacklisted pages and paused policy disable DOM sampling, incognito tabs excluded from counts", async () => {
  const h = await harness();
  h.setTabs([h.tab, { ...h.tab, id: 2, incognito: true }, { ...h.tab, id: 3, url: "https://bank.test", audible: true }]);
  h.setPolicy({ domains: ["bank.test"] }); await h.tick();
  const metrics = h.out.filter(m => m.type === "metrics").at(-1).metrics;
  assert.equal(metrics.tab_count, 2);
  assert.equal(metrics.audible_tab_count, 0);
  h.setPolicy({ domains: ["example.com"] }); await h.tick();
  assert.equal(h.requests.at(-1).enabled, false);
  const count = h.out.filter(m => m.type === "metrics").length;
  h.setPolicy({ enabled: false }); await h.tick();
  assert.equal(h.requests.at(-1).enabled, false);
  assert.equal(h.out.filter(m => m.type === "metrics").length, count);
});

test("allow mode samples only allowed hosts, keeps a denied allowed host out and still leaves incognito tabs out", async () => {
  const h = await harness();
  h.setTabs([h.tab, { ...h.tab, id: 2, incognito: true, audible: true }, { ...h.tab, id: 3, url: "https://bank.test", audible: true },
    { ...h.tab, id: 4, url: "https://m.example.com", audible: true }]);
  const sampled = () => h.out.filter(m => m.type === "page" || m.type === "metrics").length;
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
  // m.example.com is allowed through example.com but denied itself: the deny entry wins.
  assert.equal(h.out.filter(m => m.type === "metrics").at(-1).metrics.audible_tab_count, 0);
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

test("a resumed timer requires dwell and fresh text; an asynchronous pre-sleep result is discarded", async () => {
  const h = await harness(); await h.tick();
  let release;
  h.delay(new Promise(resolve => { release = resolve; }));
  h.emit("sample"); await h.flush();
  const count = h.out.filter(m => m.type === "page" || m.type === "metrics").length;
  h.advance(90000);
  release({ text: "stale before sleep", scroll_percent: 90, max_scroll_percent: 90, media: null }); await h.flush();
  assert.equal(h.out.filter(m => m.type === "page" || m.type === "metrics").length, count);
  h.delay(null); await h.tick();
  assert.equal(h.requests.at(-1).text_enabled, false);
  await h.tick();
  assert.equal(h.out.filter(m => m.type === "page").length, 2, "unchanged text is refreshed after resume");
  assert.equal(h.out.some(m => m.text === "stale before sleep"), false);
});

test("policy pause and native reconnect cannot reuse a pre-pause dwell or text cache", async () => {
  const h = await harness(); await h.tick();
  h.setPolicy({ enabled: false, text_enabled: false }); await h.tick();
  h.setPolicy({ enabled: true, text_enabled: true }); await h.tick();
  assert.equal(h.requests.at(-1).text_enabled, false);
  await h.tick();
  assert.equal(h.out.filter(m => m.type === "page").length, 2);
  h.port.onDisconnect.fire(); await h.flush();
  h.chrome.alarms.onAlarm.fire({ name: "reconnect" }); await h.flush();
  await h.tick();
  assert.equal(h.requests.at(-1).text_enabled, false);
  await h.tick();
  assert.equal(h.out.filter(m => m.type === "page").length, 3);
});

test("incognito focus and subframe messages never produce text or numeric samples", async () => {
  const h = await harness(); await h.tick();
  const before = h.out.filter(m => m.type === "page" || m.type === "selection" || m.type === "metrics").length;
  const sender = { tab: h.tab, url: "https://embedded.example", frameId: 8, documentId: "CHILD" };
  for (const type of ["hello", "selection", "sample"]) h.chrome.runtime.onMessage.fire({ type, text: "FRAME_SECRET" }, sender);
  await h.flush();
  h.tab.incognito = true; await h.tick(); h.emit("selection", { text: "PRIVATE_SECRET" }); await h.flush();
  assert.equal(h.out.filter(m => m.type === "page" || m.type === "selection" || m.type === "metrics").length, before);
  assert.equal(h.out.filter(m => m.type === "heartbeat").at(-1).window_focused, false);
  assert.equal(h.out.some(m => /SECRET/.test(m.text || "")), false);
});

test("sleep during the final tab count or selection focus check cannot publish stale data", async () => {
  const h = await harness(); await h.tick();
  let release;
  h.delayTabs(new Promise(resolve => { release = resolve; }));
  h.emit("sample"); await h.flush();
  const count = h.out.filter(m => m.type === "metrics").length;
  h.advance(90000); release([h.tab]); await h.flush();
  assert.equal(h.out.filter(m => m.type === "metrics").length, count);
  h.delayTabs(null);
  h.delayWindow(new Promise(resolve => { release = resolve; }));
  h.emit("selection", { text: "pre-sleep selection" }); await h.flush();
  h.advance(90000); release({ focused: true, state: "normal" }); await h.flush();
  assert.equal(h.out.some(m => m.text === "pre-sleep selection"), false);
});

test("a hello from a page restored from the back-forward cache rebinds the tab to that page's document", async () => {
  const h = await harness(); await h.tick();
  const from = (documentId, type, extra = {}) => h.chrome.runtime.onMessage.fire({ type, captured_at: h.now(), ...extra },
    { tab: { ...h.tab }, url: h.tab.url, frameId: 0, documentId });
  const selections = () => h.out.filter(m => m.type === "selection").map(m => [m.text, m.document_id]);
  from("D2", "hello"); await h.flush();
  from("D1", "selection", { text: "from the page left" }); await h.flush();
  assert.deepEqual(selections(), []);
  from("D1", "hello"); await h.flush();
  await h.tick();
  from("D1", "selection", { text: "from the restored page" }); await h.flush();
  assert.deepEqual(selections(), [["from the restored page", "D1"]]);
});

test("short IPC delays preserve the capture timestamp instead of relabeling old data as new", async () => {
  const h = await harness(); await h.tick();
  let release;
  h.delay(new Promise(resolve => { release = resolve; }));
  h.emit("sample"); await h.flush();
  const captured = h.now(); h.advance(4000);
  release({ captured_at: captured, text: "captured before a short sleep", scroll_percent: 50, max_scroll_percent: 50, media: null });
  await h.flush();
  assert.equal(h.out.filter(m => m.type === "page").at(-1).ts, captured / 1000);
  assert.equal(h.out.filter(m => m.type === "metrics").at(-1).ts, captured / 1000);
  h.emit("selection", { text: "captured selection", captured_at: captured }); await h.flush();
  assert.equal(h.out.filter(m => m.type === "selection").at(-1).ts, captured / 1000);
});

test("a new foreground document is reported immediately, repeated snapshots do not flood the live host", async () => {
  const h = await harness();
  const frames = () => h.out.filter(m => m.type === "live");
  h.setPolicy({ live: true, text_enabled: false });
  h.tab.status = "complete";
  await h.tick();
  await h.tick();
  assert.equal(frames().length, 1);
  h.chrome.runtime.onMessage.fire({ type: "hello" }, { tab: { ...h.tab }, url: h.tab.url, frameId: 0, documentId: "D2" });
  await h.flush();
  assert.deepEqual(frames().map(m => m.document_id), ["D1", "D2"]);
  h.setPolicy({ live: false });
  await h.tick();
  h.tab.url += "/after";
  await h.tick();
  assert.equal(frames().length, 2);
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

test("the live poll keeps running without a reply and stops when live ends or the host goes away", async () => {
  const h = await harness();
  const frames = () => h.out.filter(m => m.type === "live" && !m.ticket).length;
  h.setPolicy({ live: true, text_enabled: false });
  h.tab.status = "complete";
  await h.tick();
  const first = frames();
  await h.wait(350);
  assert.equal(frames(), first + 1);
  await h.wait(350);
  await h.wait(350);
  assert.equal(frames(), first + 3, "one lost reply stopped the poll");
  const frame = h.out.filter(m => m.type === "live").at(-1);
  h.port.onMessage.fire({ ...frame, type: "navigate", active: true }); await h.flush();
  assert.equal(h.pending(), 1, "a reply armed a second timer");
  h.setPolicy({ live: false }); await h.tick();
  assert.equal(h.pending(), 0);
  h.setPolicy({ live: true }); await h.tick();
  assert.equal(h.pending(), 1);
  h.port.onDisconnect.fire(); await h.flush();
  assert.equal(h.pending(), 0);
});

async function searchTab() {
  const h = await harness();
  h.setPolicy({ live: true });
  h.tab.url = "https://search.example/search?q=cats";
  h.tab.title = "cats - Search";
  h.tab.status = "complete";
  h.emit("hello"); await h.flush();
  const frame = h.out.filter(m => m.type === "live").at(-1);
  const inspect = { ...frame, type: "navigate", inspect: "look", search: h.tab.url };
  const replies = () => JSON.parse(JSON.stringify(h.out.filter(m => m.ticket === "look")));
  return { h, inspect, replies };
}

test("a search inspect that arrives before the page dwell answers with the visible links once the dwell has passed", async () => {
  const { h, inspect, replies } = await searchTab();
  h.setResults([{ url: "https://cats.example/", title: "Cats" }]);
  h.advance(1000);
  h.port.onMessage.fire(inspect); await h.flush();
  assert.deepEqual(replies(), []);
  await h.wait(4000);
  assert.deepEqual(replies().map(m => m.links), [[{ url: "https://cats.example/", title: "Cats" }]]);
});

test("a search inspect waiting for the dwell answers nothing when the tab changed meanwhile", async () => {
  const { h, inspect, replies } = await searchTab();
  h.setResults([{ url: "https://cats.example/", title: "Cats" }]);
  h.advance(1000);
  h.port.onMessage.fire(inspect); await h.flush();
  h.tab.url = "https://search.example/search?q=dogs";
  await h.wait(4000);
  assert.deepEqual(replies(), []);
});

test("a result title is checked against the title patterns in full and sent cut to 140 characters", async () => {
  const { h, inspect, replies } = await searchTab();
  h.setPolicy({ title_patterns: ["PRIVATE"] });
  await h.tick(); await h.tick();
  h.setResults([{ url: "https://a.example/", title: "a".repeat(140) + "PRIVATE".padEnd(20, "x") },
    { url: "https://b.example/", title: "b".repeat(300) }]);
  h.port.onMessage.fire({ ...inspect, ...h.out.filter(m => m.type === "heartbeat").at(-1), type: "navigate" }); await h.flush();
  assert.deepEqual(replies().map(m => m.links), [[{ url: "https://b.example/", title: "b".repeat(140) }]]);
});
