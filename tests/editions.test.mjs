import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import { chromium } from "playwright";
import { createRenderServer } from "../dist/app/server.js";
import { Renderer } from "../dist/render/renderer.js";
import { VerifiedContexts } from "../dist/render/verified-contexts.js";
import { chineseSite } from "./fixtures/chinese.mjs";
import { fixture } from "./fixtures/site.mjs";

for (const edition of ["lite","full"]) {
  test(edition + ": private API, delayed Chinese, capacity, cleanup and restart", async t => {
    const browsers = [];
    const renderer = new Renderer(10000, 2, async () => {
      const browser = await chromium.launch({chromiumSandbox:true, channel:edition==="full"?"chromium":undefined});
      browsers.push(browser);
      return browser;
    }, undefined, undefined, edition, 300);
    const secret = randomBytes(32).toString("hex");
    const service = createRenderServer(renderer, 10000, secret);
    const chinese = chineseSite();
    const {site} = fixture();
    t.after(async () => {
      await renderer.close();
      for (const s of [service, chinese, site]) { s.closeAllConnections(); s.close(); }
    });
    const [api, base, origin] = await Promise.all([service,chinese,site].map(async s => {
      s.listen(0,"127.0.0.1");
      await once(s,"listening");
      return "http://127.0.0.1:" + s.address().port;
    }));
    const request = (path, body, token=secret) => fetch(api+path,{
      method:"POST",headers:{
        ...(token ? {"x-webview-interactive-token":token} : {}),
        "x-webview-user":"a".repeat(64),"x-webview-source":"b".repeat(64),"x-webview-revision":"c".repeat(64)
      },body:JSON.stringify(body)
    });
    for (const path of ["/capabilities","/render.html","/verification/start","/verification/render","/verification/"+"0".repeat(36)+"/frame"]) {
      for (const token of ["","0".repeat(64)]) assert.equal((await request(path,{},token)).status,404);
    }
    assert.deepEqual(await (await request("/capabilities")).json(),{version:2,edition,timeout_ms:10000});
    assert.equal(browsers.length,0);
    const pair = ["search","chapter"].map(purpose => request("/render.html",{url:base+"/"+purpose,purpose}));
    await wait(120);
    assert.equal((await request("/render.html",{url:origin})).status,503);
    const [search,chapter] = await Promise.all(pair);
    assert.match(await search.text(), /<main><a href="\/book">简体书名與繁體書名<\/a>/);
    assert.match(await chapter.text(), /<main><p>春风吹过山谷，遠方燈火漸明。<\/p>/);
    for (let i=0;i<80 && browsers[0].isConnected();i++) await wait(50);
    assert.equal(browsers[0].isConnected(),false);
    const prompt = await request("/verification/start",{url:origin+"/verify",purpose:"search"});
    assert.equal(browsers.length,2);
    if (edition==="full") {
      assert.equal(prompt.status,202);
      const {sessionId} = await prompt.json();
      await wait(600);
      const path = "/verification/"+sessionId;
      assert.equal((await request(path+"/frame")).status,200);
      assert.equal((await request(path+"/close")).status,200);
    } else {
      assert.equal(prompt.status,200);
      assert.equal(prompt.headers.get("x-webview-result"),"verification_required");
      assert.equal(browsers[1].contexts().length,0);
    }
  });
}

test("expiry cannot tear down a borrowed page", async () => {
  let closed = 0;
  const contexts = new VerifiedContexts(1, 50);
  const scope = {user:"u",source:"s",revision:"r"};
  await contexts.save(scope,"https://example.org",{once(){},async close(){closed++}});
  const lease = await contexts.borrow(scope,"https://example.org");
  await wait(100);
  assert.equal(closed,0);
  assert.equal(await contexts.has(scope),false);
  await lease.release();
  assert.equal(closed,1);
});
