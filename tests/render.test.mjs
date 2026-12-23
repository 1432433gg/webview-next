import assert from "node:assert/strict";
import { once } from "node:events";
import { after, before, test } from "node:test";
import { chromium } from "playwright";
import { createRenderServer } from "../dist/app/server.js";
import { Renderer } from "../dist/render/renderer.js";
import { VerificationSessions } from "../dist/render/verification.js";
import { VerifiedContexts } from "../dist/render/verified-contexts.js";
import { fixture } from "./fixtures/site.mjs";

const { site: redirectSite, hits: redirectHits } = fixture(() => siteUrl);
const { site, hits } = fixture(() => redirectUrl);
const timeout = 8000;
const token = "fixture-only-test-key-with-at-least-32-bytes";
const scope = { "x-webview-user": "a".repeat(64), "x-webview-source": "b".repeat(64), "x-webview-revision": "c".repeat(64) };
let browser;
let failLaunch = true;
let siteUrl;
let redirectUrl;
let serviceUrl;
const renderer = new Renderer(timeout, 3, async () => {
  if (failLaunch) {
    failLaunch = false;
    throw new Error("Controlled browser start failure");
  }
  browser = await chromium.launch({
    chromiumSandbox: true,
    channel: "chromium",
  });
  return browser;
}, new VerificationSessions(4000, 12000), new VerifiedContexts(4, 12000));
const service = createRenderServer(renderer, timeout, token);

async function listen(server) {
  server.listen(0);
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
}

before(async () => {
  [siteUrl, serviceUrl, redirectUrl] = await Promise.all([listen(site), listen(service), listen(redirectSite)]);
});
after(async () => {
  await renderer.close();
  for (const server of [site, service, redirectSite]) {
    server.closeAllConnections();
    server.close();
    await once(server, "close");
  }
});

function render(path = "/inspect", options = {}, signal) {
  return fetch(serviceUrl + "/render.html", {
    method: "POST",
    headers: { "x-webview-interactive-token": token },
    body: JSON.stringify({ url: siteUrl + path, ...options }),
    signal,
  });
}

function scoped(endpoint, path, options = {}, binding = scope) {
  return fetch(serviceUrl + "/verification/" + endpoint, {
    method: "POST",
    headers: { "x-webview-interactive-token": token, ...binding },
    body: JSON.stringify({ url: siteUrl + path, ...options }),
  });
}

function interactive(path, options = {}, binding = scope) {
  return scoped("start", path, options, binding);
}

function action(sessionId, operation, data, authenticated = true) {
  return fetch(`${serviceUrl}/verification/${sessionId}/${operation}`, {
    method: "POST",
    headers: authenticated ? { "x-webview-interactive-token": token } : {},
    body: data ? JSON.stringify(data) : undefined,
  });
}

test("reports browser errors and recovers on the next render", async () => {
  assert.equal((await fetch(serviceUrl + "/health")).status, 200);
  const first = await render();
  assert.equal(first.status, 503);
  assert.deepEqual(await first.json(), { error: "browser_unavailable" });
  const recovered = await render();
  assert.equal(recovered.status, 200);
  assert.match(await recovered.text(), /<main>GET\|\|\|<\/main>/);
  assert.equal(browser.contexts().length, 0);
});

test("waits for an empty search document to render or navigate without replaying a POST", async () => {
  const before = performance.now();
  const updated = await render("/empty-update", { http_method: "POST", body: "q=fixture" });
  assert.equal(updated.status, 200);
  assert.equal(updated.headers.get("x-webview-status"), "200");
  assert.match(await updated.text(), /href="\/book">Delayed book/);
  assert.ok(performance.now() - before < timeout);
  assert.deepEqual(hits.filter(hit => hit.path === "/empty-update").map(hit => [hit.method, hit.body]), [["POST", "q=fixture"]]);

  const navigated = await interactive("/empty-navigate");
  assert.equal(navigated.status, 200);
  assert.equal(decodeURIComponent(navigated.headers.get("x-webview-final-url")), siteUrl + "/search-ready");
  assert.match(await navigated.text(), /href="\/book">Navigated book/);

  const history = await interactive("/empty-history");
  assert.equal(history.status, 200);
  assert.equal(decodeURIComponent(history.headers.get("x-webview-final-url")), siteUrl + "/search-ready");
  assert.match(await history.text(), /href="\/book">History book/);
  assert.equal(hits.filter(hit => hit.path === "/search-ready").length, 1);
});

test("distinguishes blank, still loading, no-match and non-text documents", async () => {
  const [blank, loading, workspace] = await Promise.all([
    render("/empty-still"), render("/empty-loading"), interactive("/empty-still"),
  ]);
  assert.equal(blank.status, 502);
  assert.equal((await blank.json()).error, "empty_document");
  assert.equal(loading.status, 504);
  assert.equal((await loading.json()).error, "render_timeout");
  assert.equal(workspace.status, 502);
  assert.equal((await workspace.json()).error, "empty_document");

  const delayedDeadline = setTimeout(() => {
    // Hold the event loop across both the collection cutoff and the request deadline.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 650);
  }, timeout - 400);
  try {
    const atDeadline = await interactive("/empty-still");
    assert.equal(atDeadline.status, 502);
    assert.equal((await atDeadline.json()).error, "empty_document");
  } finally {
    clearTimeout(delayedDeadline);
  }

  for (const [path, expected] of [
    ["/search-no-matches", /No books matched/],
    ["/image-only", /<img/],
    ["/controls-only", /<input/],
  ]) {
    const normal = await render(path);
    assert.equal(normal.status, 200);
    assert.match(await normal.text(), expected);
  }
});

test("keeps readable text in display-contents containers and ignores hidden text", async () => {
  for (const [path, expected] of [
    ["/no-matches-box", /<h1>No matches found<\/h1>/],
    ["/no-matches-contents", /<h1>No matches found<\/h1>/],
    ["/contents-text", /Visible text directly in a boxless container/],
  ]) {
    const page = await render(path);
    assert.equal(page.status, 200, path);
    assert.equal(page.headers.get("x-webview-status"), "200");
    assert.match(await page.text(), expected);
  }

  const hidden = await render("/contents-hidden");
  assert.equal(hidden.status, 502);
  assert.deepEqual(await hidden.json(), { error: "empty_document" });
});

test("renders POST, request headers, page JavaScript and an explicit script", async () => {
  const response = await render("/redirect-post", {
    http_method: "POST",
    body: "book=next",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "X-Test": "header-value" },
    js_source: "document.body.dataset.script = (Number(document.body.dataset.script) || 0) + 1",
    wait_ms: 140,
  });
  assert.equal(response.status, 200);
  assert.equal(decodeURIComponent(response.headers.get("x-webview-final-url")), siteUrl + "/post");
  const html = await response.text();
  assert.match(html, /<main>POST\|book=next\|header-value\|<\/main>/);
  assert.match(html, /data-script="1"/);
  assert.match(html, /data-ready="timer-finished"/);
  assert.equal(browser.contexts().length, 0);
});

test("single submission blocks POST replay but follows redirects converted to GET", async () => {
  const options = {
    http_method: "POST", single_submission: true, body: "q=%C8%FD",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  };
  assert.equal((await render("/single-submit", { ...options, single_submission: "true" })).status, 400);
  for (const code of [307, 308, 303, 302, 301]) {
    const start = hits.length;
    const response = await render("/single-submit?code=" + code, options);
    const requests = hits.slice(start).filter(hit => ["/single-submit", "/post"].includes(hit.path));
    const expected = [["/single-submit", "POST", options.body, options.headers["Content-Type"]]];
    if (code === 307 || code === 308) {
      assert.equal(response.status, 502);
      assert.deepEqual(await response.json(), { error: "form_resubmission_blocked" });
    } else {
      assert.equal(response.status, 200);
      expected.push(["/post", "GET", "", ""]);
    }
    assert.deepEqual(requests.map(r => [r.path, r.method, r.body, r.contentType]), expected);
  }
});

test("keeps the redirect URL and resolves relative resources there", async () => {
  const response = await render("/redirect", { wait_ms: 200 });
  assert.equal(response.status, 200);
  assert.equal(decodeURIComponent(response.headers.get("x-webview-final-url")), siteUrl + "/nested/page?redirected=yes");
  assert.equal(response.headers.get("x-webview-status"), "200");
  assert.match(await response.text(), /<p>relative content<\/p>/);
});

test("distinguishes site status from service errors", async () => {
  const missing = await render("/missing");
  assert.equal(missing.status, 200);
  assert.equal(missing.headers.get("x-webview-status"), "404");
  assert.match(await missing.text(), /<main>GET/);

  const invalid = await render("/", { url: "file:///etc/passwd" });
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: "invalid_url" });

  const script = await render("/", { js_source: 'throw new Error("fixture")' });
  assert.equal(script.status, 502);
  assert.deepEqual(await script.json(), { error: "script_failed" });
});

test("isolates concurrent cookies and scopes custom headers to the initial origin", async () => {
  const values = await Promise.all(["alpha", "beta", ""].map(async value => {
    const response = await render("/inspect", { headers: { cookie: value ? "reader=" + value : "" } });
    assert.equal(response.status, 200);
    return (await response.text()).match(/<main>GET\|\|\|(.*?)<\/main>/)?.[1];
  }));
  assert.deepEqual(values, ["reader=alpha", "reader=beta", ""]);
  const cross = await render("/cross-origin", {
    headers: { cookie: "reader=alpha", "x-test": "local-only" },
  });
  assert.match(await cross.text(), /<main>GET\|\|\|<\/main>/);
  assert.equal(browser.contexts().length, 0);
});

async function checkRedirectReturn(send, rewrite, initialCookie) {
  const firstHop = hits.length;
  const firstRelay = redirectHits.length;
  const payload = "book=next";
  const contentType = "application/x-www-form-urlencoded";
  const response = await send(`/round-trip-start?rewrite=${rewrite}`, {
    http_method: "POST",
    body: payload,
    headers: { cookie: "reader=initial", "x-test": "round-trip-marker", "content-type": contentType },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-webview-status"), "200");
  assert.equal(decodeURIComponent(response.headers.get("x-webview-final-url")), siteUrl + "/round-trip-return");
  assert.match(await response.text(), /<main>Returned to source<\/main>/);
  const visitedSource = hits.slice(firstHop).filter(hit => hit.path.startsWith("/round-trip-"));
  assert.deepEqual(visitedSource, [
    { path: "/round-trip-start", method: "POST", body: payload, custom: "round-trip-marker", cookie: initialCookie, contentType },
    { path: "/round-trip-return", method: rewrite ? "GET" : "POST", body: rewrite ? "" : payload,
      custom: "round-trip-marker", cookie: "", contentType: rewrite ? "" : contentType },
  ]);
  const relays = redirectHits.slice(firstRelay).filter(hit => hit.path === "/round-trip-relay");
  assert.deepEqual(relays.map(({ method, body, custom, cookie }) => ({ method, body, custom, cookie })), [
    { method: "POST", body: payload, custom: "", cookie: "" },
  ]);
}

test("restores source headers when a legacy one-shot redirect returns to the initial origin", async () => {
  await checkRedirectReturn(render, true, "reader=initial");
  await checkRedirectReturn(render, false, "reader=initial");
  assert.equal(browser.contexts().length, 0);
});

test("times out, closes contexts after cancellation and accepts new work", async () => {
  const stalled = await render("/slow");
  assert.equal(stalled.status, 504);
  assert.deepEqual(await stalled.json(), { error: "render_timeout" });
  assert.equal(browser.contexts().length, 0);

  const client = new AbortController();
  const previousHits = hits.length;
  const running = render("/slow", {}, client.signal);
  const aborted = assert.rejects(running, { name: "AbortError" });
  try {
    for (let i = 0; i < 100 && hits.length === previousHits; i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.ok(hits.length > previousHits);
  } finally {
    client.abort();
  }
  await aborted;
  for (let i = 0; i < 100 && browser.contexts().length; i++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  assert.equal(browser.contexts().length, 0);
  assert.equal((await render()).status, 200);
});

test("recognizes automatic browser completion and keeps legacy HTML", async () => {
  const next = await interactive("/verify-auto");
  if (next.status === 202) {
    await action((await next.json()).sessionId, "close");
  }
  assert.equal(next.status, 200);
  assert.equal(next.headers.get("x-webview-status"), "200");
  assert.match(await next.text(), /Verified fixture content/);
  const previous = await render("/verify");
  assert.equal(previous.status, 200);
  assert.equal(previous.headers.get("x-webview-result"), "verification_required");
  assert.equal(previous.headers.get("x-webview-status"), "403");
  assert.match(await previous.text(), /Fixture input/);
  assert.equal(browser.contexts().length, 0);
  const optedByOldClient = await fetch(serviceUrl + "/render.html", {
    method: "POST", headers: { "x-webview-interactive-token": token },
    body: JSON.stringify({ url: siteUrl + "/verify" }),
  });
  assert.equal(optedByOldClient.status, 200);
  assert.equal(optedByOldClient.headers.get("x-webview-result"), "verification_required");
  await optedByOldClient.text();
  assert.equal(browser.contexts().length, 0);
});

async function checkCrossOriginPost(status, hasVerifiedState) {
  const path = `/cross-redirect-${status}`;
  const previousHits = hits.length;
  const previousRedirectHits = redirectHits.length;
  const response = await scoped("render", path, {
    http_method: "POST",
    body: "book=next",
    headers: { cookie: "reader=initial", "x-test": "origin-only" },
  });
  assert.equal(response.status, 200);
  assert.equal(decodeURIComponent(response.headers.get("x-webview-final-url")), redirectUrl + "/inspect");
  await response.text();
  const [initial] = hits.slice(previousHits);
  assert.equal(hits.slice(previousHits).filter(hit => hit.path === path).length, 1);
  assert.deepEqual([initial.path, initial.method, initial.body, initial.custom], [path, "POST", "book=next", "origin-only"]);
  assert.match(initial.cookie, hasVerifiedState ? /fixtureClearance=confirmed/ : /reader=initial/);
  assert.deepEqual(redirectHits.slice(previousRedirectHits).filter(hit => hit.path === "/inspect"), [{
    path: "/inspect", method: status === 307 ? "POST" : "GET",
    body: status === 307 ? "book=next" : "", cookie: "", custom: "",
    contentType: status === 307 ? "application/octet-stream" : "",
  }]);
}

test("retains a private browser context and never repeats the initiating POST", async () => {
  await checkCrossOriginPost(303, false);
  await checkCrossOriginPost(307, false);
  const previousRedirectHits = redirectHits.length;
  const isolated = await interactive("/cross-redirect-307", {headers:{cookie:"only=initial","x-test":"private"}});
  assert.equal(isolated.status, 200);
  const redirected = redirectHits.slice(previousRedirectHits);
  assert.deepEqual(redirected.filter(hit => hit.path !== "/favicon.ico").map(hit => hit.path), ["/inspect"]);
  for (const hit of redirected) {
    assert.equal(hit.cookie, "");
    assert.equal(hit.custom, "");
  }
  const previousCalls = hits.filter(hit => hit.path === "/verify" && hit.method === "POST").length;
  const next = await interactive("/verify", { http_method: "POST", body: "search=fixture" });
  assert.equal(next.status, 202);
  const pending = await next.json();
  assert.equal(pending.origin, siteUrl);
  assert.equal(pending.status, "verification_required");
  assert.equal(browser.contexts().length, 1);
  assert.equal((await interactive("/verify", { http_method: "POST", body: "duplicate" })).status, 409);
  assert.equal((await action(pending.sessionId, "frame", undefined, false)).status, 404);
  assert.equal((await action(pending.sessionId, "result")).status, 202);
  const frame = await (await action(pending.sessionId, "frame")).json();
  assert.equal(frame.origin, siteUrl);
  assert.equal(Buffer.from(frame.jpeg, "base64").subarray(0, 2).toString("hex"), "ffd8");
  assert.equal((await action(pending.sessionId, "input", { kind: "text", text: "fixture", origin: "https://wrong.invalid" })).status, 409);
  assert.equal((await action(pending.sessionId, "input", { kind: "text", text: "fixture", origin: frame.origin })).status, 200);
  assert.equal((await action(pending.sessionId, "input", { kind: "key", key: "Enter", origin: frame.origin })).status, 200);
  let result;
  for (let attempt = 0; attempt < 50; attempt++) {
    result = await action(pending.sessionId, "result");
    if (result.status === 200) break;
    assert.equal(result.status, 202);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(result.status, 200);
  assert.equal(decodeURIComponent(result.headers.get("x-webview-final-url")), siteUrl + "/verified");
  assert.match(await result.text(), /Verified fixture content/);
  assert.equal((await action(pending.sessionId, "result")).status, 410);
  assert.equal(hits.filter(hit => hit.path === "/verify" && hit.method === "POST").length, previousCalls + 1);
  assert.equal((await action(pending.sessionId, "accept")).status, 200);
  assert.equal((await action(pending.sessionId, "accept")).status, 410);
  const ready = await interactive("/verify");
  assert.equal(ready.status, 200);
  assert.match(await ready.text(), /Verified fixture content/);
  await checkCrossOriginPost(303, true);
  await checkCrossOriginPost(307, true);
  const retainedCookie = hits.findLast(hit => hit.path === "/cross-redirect-307").cookie;
  await checkRedirectReturn((path, options) => scoped("render", path, options), true, retainedCookie);
  await Promise.all(Object.entries({
    "x-webview-user": "d",
    "x-webview-source": "e",
  }).map(async ([field, digit]) => {
    const isolated = await scoped("render", "/verify", {}, { ...scope, [field]: digit.repeat(64) });
    assert.equal(isolated.status, 200);
    assert.equal(isolated.headers.get("x-webview-result"), "verification_required");
    await isolated.text();
  }));
  assert.equal(browser.contexts().length, 1);
  const changed = await scoped("render", "/verify", {}, { ...scope, "x-webview-revision": "f".repeat(64) });
  assert.equal(changed.headers.get("x-webview-result"), "verification_required");
  await changed.text();
  assert.equal(browser.contexts().length, 0);
});

test("closing and idling a retained context releases capacity", async () => {
  let pending = await (await interactive("/verify")).json();
  assert.equal(browser.contexts().length, 1);
  assert.equal((await render()).status, 200);
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal((await action(pending.sessionId, "frame")).status, 200);
  assert.equal((await action(pending.sessionId, "close")).status, 200);
  assert.equal((await action(pending.sessionId, "frame")).status, 410);
  assert.equal(browser.contexts().length, 0);
  pending = await (await interactive("/verify")).json();
  await new Promise(resolve => setTimeout(resolve, 4300));
  assert.equal((await action(pending.sessionId, "frame")).status, 410);
  assert.equal(browser.contexts().length, 0);
});

test("reserves ordinary capacity while distinct users verify", async () => {
  const users = ["1", "2"].map(digit => ({ ...scope, "x-webview-user": digit.repeat(64) }));
  const replies = await Promise.all(users.map(binding => interactive("/verify", {}, binding)));
  assert.deepEqual(replies.map(response => response.status), [202, 202]);
  const pending = await Promise.all(replies.map(response => response.json()));
  try {
    assert.equal((await interactive("/verify", {}, { ...scope, "x-webview-user": "3".repeat(64) })).status, 503);
    assert.equal((await render()).status, 200);
  } finally {
    await Promise.all(pending.map(session => action(session.sessionId, "close")));
  }
  assert.equal(browser.contexts().length, 0);
});

test("expires accepted source state and returns verification-required again", async () => {
  const next = await interactive("/verify");
  assert.equal(next.status, 202);
  const { sessionId, origin } = await next.json();
  assert.equal((await action(sessionId, "input", { kind: "text", text: "fixture", origin })).status, 200);
  assert.equal((await action(sessionId, "input", { kind: "key", key: "Enter", origin })).status, 200);
  let result;
  for (let i = 0; i < 20; i++) {
    result = await action(sessionId, "result");
    if (result.status === 200) break;
    assert.equal(result.status, 202);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.equal(result.status, 200);
  await result.text();
  assert.equal((await action(sessionId, "accept")).status, 200);
  const status = async () => (await (await scoped("status", "/verify")).json()).active;
  assert.equal(await status(), true);
  await new Promise(resolve => setTimeout(resolve, 12300));
  assert.equal(await status(), false);
  const expired = await scoped("render", "/verify");
  assert.equal(expired.headers.get("x-webview-result"), "verification_required");
  await expired.text();
  assert.equal(browser.contexts().length, 0);
});
