import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";

const headers = {"x-webview-interactive-token":process.env.WEBVIEW_INTERACTIVE_TOKEN};
const edition = process.env.WEBVIEW_EDITION;
const api = "http://127.0.0.1:8050";
const caps = await (await fetch(api+"/capabilities", {method:"POST", headers})).json();
console.log(caps);
assert.equal(caps.edition, edition);
assert.equal(caps.single_submission, true);
assert.equal((await fetch(api+"/capabilities",{method:"POST"})).status, 404);
const {readdirSync} = await import("node:fs");
const inventory = readdirSync("/opt/playwright");
assert.equal(inventory.some(x=>x.startsWith("chromium-")),edition==="full");
assert.equal(inventory.some(x=>x.startsWith("chromium_headless_shell-")),edition==="lite");
const fixture = createServer((req, res) => {
  if (req.url === "/verify") {
    res.writeHead(403, {"cf-mitigated":"challenge","content-type":"text/html"});
    return res.end("<button>Fixture</button>");
  }
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.end('<main></main><script>document.querySelector("main").textContent = "简体與繁體"</script>');
});
fixture.listen(0, "127.0.0.1");
await once(fixture, "listening");

try {
  const url = `http://127.0.0.1:${fixture.address().port}/`;
  const res = await fetch("http://127.0.0.1:8050/render.html", {
    method: "POST",
    headers, body: JSON.stringify({ url }),
  });
  const html = await res.text();
  assert.equal(res.status, 200, html);
  assert.equal(res.headers.get("x-webview-status"), "200");
  assert.match(html, /<main>简体與繁體<\/main>/);
  const prompt = await fetch(api+"/verification/start",{method:"POST", headers:{
    ...headers, "x-webview-user":"a".repeat(64), "x-webview-source":"b".repeat(64), "x-webview-revision":"c".repeat(64)
  },body:JSON.stringify({url:url+"verify"})});
  if (edition === "full") {
    assert.equal(prompt.status,202);
    const {sessionId} = await prompt.json();
    assert.equal((await fetch(api+"/verification/"+sessionId+"/close",{method:"POST",headers})).status,200);
  } else {
    assert.equal(prompt.status,200);
    assert.equal(prompt.headers.get("x-webview-result"),"verification_required");
  }
  console.log(`Chromium render passed on ${process.platform}/${process.arch}`);
} finally {
  fixture.close();
}
