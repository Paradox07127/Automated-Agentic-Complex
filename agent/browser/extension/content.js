// Text is requested explicitly by the local policy.
let enabled = false, textEnabled = false, dirty = true, lastText = null, lastSelection = "";
let lastURL = location.href;
let stopped = false, timer = null, observer = null;
const listeners = [];
const excluded = 'input, textarea, select, option, form, [contenteditable]:not([contenteditable="false"]), [role="textbox"], script, style, noscript, [hidden], [aria-hidden="true"]';
function stop() {
  if (stopped) return;
  stopped = true;
  enabled = textEnabled = false;
  lastText = null; lastSelection = "";
  clearInterval(timer);
  observer?.disconnect();
  for (const [target, name, listener] of listeners) target.removeEventListener(name, listener);
  listeners.length = 0;
  try { chrome.runtime.onMessage.removeListener(receiveSnapshot); } catch {}
}
function alive() {
  if (stopped) return false;
  try { if (chrome.runtime?.id) return true; } catch {}
  stop();
  return false;
}
function send(message) {
  if (!alive()) return;
  try {
    // A reload can throw synchronously, before sendMessage returns its Promise.
    chrome.runtime.sendMessage(message).catch(error => {
      if (!alive() || /extension context invalidated/i.test(String(error?.message || error))) stop();
    });
  } catch { stop(); }
}
function listen(name, listener, target = document) {
  target.addEventListener(name, listener);
  listeners.push([target, name, listener]);
}
const editable = (node) => (node?.nodeType === 1 ? node : node?.parentElement)?.closest(excluded);

function pageText() {
  const root = document.querySelector("article") || document.querySelector("main") || document.body;
  if (!root || editable(root)) return "";
  // Walk rendered text only, never form values or contenteditable contents. Stop at the cap.
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      if (editable(node) || !node.parentElement?.checkVisibility?.({ checkVisibilityCSS: true })) return NodeFilter.FILTER_REJECT;
      return NodeFilter.FILTER_ACCEPT;
    },
  });
  let text = "", node;
  while (text.length < 2000 && (node = walker.nextNode())) text += " " + node.textContent.replace(/\s+/g, " ");
  return text.trim().slice(0, 2000);
}

function snapshot(collectText, forceText) {
  if (location.href !== lastURL) { lastURL = location.href; dirty = true; lastText = null; }
  const result = { captured_at: Date.now() };
  if (collectText && (dirty || forceText)) {
    const text = pageText();
    if (text !== lastText || forceText) result.text = text;
    lastText = text;
    dirty = false;
  }
  return result;
}

function receiveSnapshot(message, _sender, respond) {
  if (message?.type !== "snapshot") return;
  if (!alive()) { respond(null); return; }
  enabled = message.enabled === true;
  textEnabled = enabled && message.text_enabled === true;
  if (!textEnabled) { lastText = null; lastSelection = ""; dirty = true; }
  if (!enabled || document.visibilityState !== "visible") { respond(null); return; }
  respond(snapshot(textEnabled, message.force_text === true));
}
chrome.runtime.onMessage.addListener(receiveSnapshot);
observer = new MutationObserver((changes) => {
  if (alive() && changes.some(c => !editable(c.target))) dirty = true;
});
observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true });

function reportSelection() {
  if (!alive() || !enabled || !textEnabled || document.visibilityState !== "visible") return;
  const selection = editable(document.activeElement) ? null : getSelection();
  const text = !selection || editable(selection.anchorNode) || editable(selection.focusNode) ||
    selection.rangeCount && [...document.querySelectorAll(excluded)].some(el => selection.getRangeAt(0).intersectsNode(el))
    ? "" : String(selection).trim().slice(0, 2000);
  if (text === lastSelection) return;
  lastSelection = text;
  send(text ? { type: "selection", text, captured_at: Date.now() } : { type: "selection_cleared", captured_at: Date.now() });
}
listen("mouseup", () => setTimeout(reportSelection, 0));
listen("keyup", (e) => { if (e.shiftKey) reportSelection(); });
listen("selectionchange", () => { if (alive() && lastSelection && !String(getSelection() || "").trim()) reportSelection(); });
listen("visibilitychange", () => { enabled = false; textEnabled = false; send({ type: "sample" }); });
// A back-forward cache restore runs no script again: background still holds the document shown before it.
listen("pageshow", (e) => { if (e.persisted) send({ type: "hello" }); }, window);
// Coalesce mutations; background verifies window focus and policy before reading.
timer = setInterval(() => { if (alive() && enabled && document.visibilityState === "visible") send({ type: "sample" }); }, 5000);
send({ type: "hello" });
