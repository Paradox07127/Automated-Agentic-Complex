import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { readFile } from "node:fs/promises";
const source = await readFile(new URL("content.js", import.meta.url), "utf8");
function harness() {
  let receive, reads = 0, selected = "", selectionReads = 0;
  const handlers = {}, sent = [];
  const runtime = { id: "test-extension", onMessage: {
    addListener: f => { receive = f; }, removeListener: () => {},
  }, sendMessage: m => { sent.push(m); return Promise.resolve(); } };
  const element = excluded => ({ nodeType: 1, closest: () => excluded ? {} : null, checkVisibility: () => true });
  const article = element(false), input = element(true);
  const nodes = [
    { parentElement: article, get textContent() { reads++; return "Article one"; } },
    { parentElement: input, get textContent() { throw Error("must never read editor contents"); } },
  ];
  const document = {
    activeElement: article, visibilityState: "visible", documentElement: {}, body: article,
    querySelector: () => article, querySelectorAll: () => [],
    createTreeWalker: (root, _show, filter) => { let i = 0; return { nextNode() {
      while (i < nodes.length) { const node = nodes[i++]; if (filter.acceptNode(node) === 1) return node; } return null;
    } }; }, addEventListener: (event, f) => { handlers[event] = f; },
    removeEventListener: (event, f) => { if (handlers[event] === f) delete handlers[event]; },
  };
  const window = { addEventListener: document.addEventListener, removeEventListener: document.removeEventListener };
  vm.runInNewContext(source, { document, window, location: { href: "https://example.com" },
    NodeFilter: { SHOW_TEXT: 4, FILTER_REJECT: 2, FILTER_ACCEPT: 1 },
    MutationObserver: class { observe() {} disconnect() {} },
    chrome: { runtime },
    setInterval: () => 1, clearInterval() {}, setTimeout: f => f(), getSelection: () => ({ anchorNode: article, focusNode: article,
      toString: () => { selectionReads++; return selected; }, rangeCount: 0 }),
  });
  return { document, handlers, sent,
    reads: () => reads, selectionReads: () => selectionReads,
    selection: s => { selected = s; },
    snapshot: (enabled = true, text_enabled = false) => {
      let value; receive({ type: "snapshot", enabled, text_enabled }, {}, v => { value = v; }); return value;
    },
  };
}

test("a sample without text never reads text nodes or selection strings", () => {
  const h = harness();
  assert.equal(h.snapshot().text, undefined);
  h.selection("secret"); h.handlers.mouseup();
  assert.equal(h.reads(), 0);
  assert.equal(h.selectionReads(), 0);
  assert.equal(h.snapshot(false), null);
});

test("text extraction skips editors", () => {
  const h = harness();
  assert.equal(h.snapshot(true, true).text, "Article one");
});

test("moving into an editor clears the shared selection without reading it", () => {
  const h = harness(); h.snapshot(true, true);
  h.selection("paragraph"); h.handlers.mouseup();
  assert.deepEqual(h.sent.at(-1).type, "selection");  // control: a page selection is shared
  h.document.activeElement = { nodeType: 1, closest: () => ({}) };
  const reads = h.selectionReads();
  h.handlers.mouseup(); h.handlers.mouseup();
  assert.deepEqual(h.sent.slice(-2).map(m => m.type), ["selection", "selection_cleared"]);
  assert.equal(h.selectionReads(), reads);
});
