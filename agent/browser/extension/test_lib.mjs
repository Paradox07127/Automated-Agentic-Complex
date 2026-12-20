import assert from "node:assert/strict";
import test from "node:test";
import { blocked, clearedMessage, heartbeat, hostOf, textMessage } from "./lib.js";

const tab = { id: 7, url: "https://github.com/me/repo?x=1", title: "PR", audible: true };
const nulls = { browser_session: null, tab_id: 7, document_id: null, revision: null };
const deny = domains => ({ mode: "deny", domains, allow_domains: [] });

test("blocked matches the host or a subdomain only", () => {
  assert.equal(blocked("mybank.icbc.com.cn", deny(["icbc.com.cn"])), true);
  assert.equal(blocked("noticbc.com.cn", deny(["icbc.com.cn"])), false);
  assert.equal(blocked(null, deny(["icbc.com.cn"])), false);
});

test("blocked compares the A-label without the root dot, as agentd stores and matches domains", () => {
  assert.equal(blocked(hostOf("https://münchen.de/"), deny(["xn--mnchen-3ya.de"])), true);
  assert.equal(blocked("xn--mnchen-3ya.de", deny(["xn--mnchen-3ya.de"])), true);
  assert.equal(blocked("example.com.", deny(["example.com"])), true);
  assert.equal(blocked(hostOf("https://m.Example.com./x"), deny(["example.com"])), true);
  assert.equal(blocked("example.com.", { mode: "allow", domains: [], allow_domains: ["example.com"] }), false);
});

test("allow mode blocks every host but the allowed ones and their subdomains; a missing mode is allow", () => {
  const allow = { mode: "allow", domains: [], allow_domains: ["GitHub.com"] };
  assert.equal(blocked("gist.github.COM", allow), false);
  assert.equal(blocked("gist.github.com", { ...allow, domains: ["gist.github.com"] }), true, "a deny entry wins over an allowed host");
  assert.equal(blocked("github.com", allow), false);
  assert.equal(blocked("notgithub.com", allow), true);
  assert.equal(blocked("example.com", allow), true);
  assert.equal(blocked("github.com", { domains: [], allow_domains: [] }), true);
  assert.equal(blocked("github.com", { domains: [], allow_domains: ["github.com"] }), false);
  assert.equal(heartbeat(tab, true, { ...allow, allow_domains: [] }, 0).url_host, "<hidden>");
  assert.equal(textMessage("page", tab, "x", allow, 0).url_host, "github.com");
  assert.equal(textMessage("page", tab, "x", { ...allow, allow_domains: ["example.com"] }, 0), null);
  assert.equal(clearedMessage(tab, { ...allow, allow_domains: [] }, 0), null);
});

test("heartbeat carries no URL path and hides blacklisted hosts", () => {
  const beat = heartbeat(tab, true, deny([]), 1792300000000);
  assert.deepEqual(beat, { type: "heartbeat", ts: 1792300000, url_host: "github.com", title: "PR", audible: true,
                           visible: true, tab_id: 7, window_focused: true, ...nulls });
  const hidden = heartbeat({ ...tab, url: "https://mybank.icbc.com.cn/a" }, true, deny(["icbc.com.cn"]), 0);
  assert.equal(hidden.url_host, "<hidden>");
  assert.equal(hidden.title, null);
});

test("textMessage drops blacklisted, non-http and empty text and caps length", () => {
  assert.equal(textMessage("page", { ...tab, url: "https://icbc.com.cn/" }, "x", deny(["icbc.com.cn"]), 0), null);
  assert.equal(textMessage("page", { ...tab, url: "file:///a" }, "x", deny([]), 0), null);
  assert.equal(textMessage("selection", tab, "   ", deny([]), 0), null);
  assert.equal(textMessage("page", tab, "长".repeat(3000), deny([]), 0).text.length, 2000);
});
