import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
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
  test(edition + ": site headers and chapter controls cannot complete or block a chapter", async t => {
    const renderer = new Renderer(15000, 4, undefined, undefined, undefined, edition);
    const key = randomBytes(32).toString("hex");
    const service = createRenderServer(renderer, 15000, key);
    const hits = [];
    const paragraph = '<p>春日山谷，微風輕拂樹梢。</p>';
    const home = '<a href="/">示例书城</a>';
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><path d="M6 3L14 10L6 17" stroke="black" fill="none"/></svg>';
    const image = alt => `<img width="20" height="20" alt="${alt}" src="data:image/svg+xml,${encodeURIComponent(svg)}">`;
    const next = '<a href="/next" rel="next" aria-label="下一章">下一章';
    const icon = next + image("下一章") + "</a>";
    const links = {
      "/icon": icon,
      "/only": icon,
      "/text": next + "</a>",
      "/nav": `<nav>${icon}</nav>`,
      "/split": `<a href="/next"><span>下</span>一章${image("")}</a>`,
      "/aria": `<a href="/prev" aria-label="Previous chapter">${image("")}</a>`,
      "/alt": `<a href="/prev">${image("上一章")}</a>`,
      "/action": `<a href="/next" aria-label="Go to next chapter">${image("")}</a>`,
      "/title": `<a href="/next" title="阅读下一章">${image("")}</a>`,
      "/titled": `<a href="/next" title="前往下一章：雨后归来">${image("")}</a>`,
      "/named": `<span id="name" hidden="">上一章 第三章</span><a href="/prev" aria-labelledby="name">${image("")}</a>`,
      "/comic": `<a href="/next" rel="next">${image("第 1 頁")}</a>`,
    };
    const comic = alt => `<a rel="next" href="/p2">${image(alt)}</a>`;
    const pages = {
      "/page": comic("第1页"),
      "/rain": comic("第1页：雨中回家的孩子"),
      "/after": comic("第1页：雨后回家的孩子"),
      "/school": comic("放学后回家的路"),
      "/caption": `<a rel="next" href="/p2">山下回荡着歌声${image("")}</a>`,
      "/description": `<a rel="next" href="/p2" title="The next chapter of their lives">${image("")}</a>`,
      "/accessible": `<a rel="next" href="/p2" aria-label="雨后回家的孩子">${image("")}</a>`,
      "/reference": `<span id="desc" hidden="">第1页：雨后回家的孩子</span><a rel="next" href="/p2" aria-labelledby="desc">${image("")}</a>`,
    };
    const logo = '<img width="48" height="28" src="data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22/%3E">';
    const site = createServer((req, res) => {
      if (req.url === "/favicon.ico") return res.writeHead(404).end();
      hits.push([req.method, req.url]);
      const [, tag, mode] = req.url.split("/");
      const nested = '<div role="main" aria-busy="true">加载中…</div>';
      const contents = home + (mode === "missing" ? logo : mode === "busy" ? nested : "");
      const headers = {
        banner: `<div role="banner">${contents}</div>`,
        header: `<header>${contents}</header>`,
        links: `${home}<a rel="up" href="/toc">章节列表</a><a rel="home" href="/home">${logo}</a>`,
      };
      const chapter = '<article id="chapter"><h1>第一章</h1><nav><a href="/next">下一章</a></nav></article>';
      const timer = `<script>setTimeout(()=>document.querySelector("article").insertAdjacentHTML("beforeend",${JSON.stringify(paragraph)}),2600)</script>`;
      res.setHeader("Content-Type", "text/html;charset=utf-8");
      if (Object.hasOwn(pages, req.url)) return res.end(`<!doctype html><main>${pages[req.url]}</main>`);
      if (Object.hasOwn(links, req.url)) {
        const delayed = req.url !== "/only" && req.url !== "/comic";
        return res.end(`<!doctype html><body><article id="chapter"><h1>第一章</h1>${links[req.url]}</article>${delayed ? timer : ""}</body>`);
      }
      const body = mode === "busy" ? paragraph : chapter + (mode === "delayed" ? timer : "");
      res.end("<!doctype html><body>" + headers[tag] + body + "</body>");
    });
    t.after(async () => {
      await renderer.close();
      for (const server of [site, service]) { server.closeAllConnections(); server.close(); }
    });
    const [origin, api] = await Promise.all([site, service].map(async server => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      return "http://127.0.0.1:" + server.address().port;
    }));
    const check = async (path, mode) => {
      const start = performance.now();
      const response = await fetch(api + "/render.html", {
        method: "POST", headers: { "x-webview-interactive-token": key },
        body: JSON.stringify({ url: origin + path, purpose: "chapter", wait_ms: 0 }),
      });
      const requests = hits.filter(([,url]) => url === path);
      assert.deepEqual(requests, [["GET", path]]);
      const html = (await response.text()).replace(/<script\b[^>]*>.*?<\/script>/gis, "");
      let result;
      if (mode === "missing") {
        assert.equal(response.status, 504);
        result = JSON.parse(html).error;
        assert.equal(result, "render_timeout");
      } else {
        assert.equal(response.status, 200);
        assert.equal(response.headers.get("x-webview-status"), "200");
        if (mode === "page") {
          result = html.match(/<main>(.*?)<\/main>/s)?.[1];
          assert.equal(result, pages[path]);
        } else {
          result = mode === "busy" ? html : html.match(/<article id="chapter">.*?<\/article>/s)?.[0];
          assert.ok(html.includes(links[path] ?? home), html);
          if (mode !== "comic") assert.ok(result?.includes(paragraph), html);
        }
      }
      t.diagnostic(JSON.stringify({edition, path, mode, requests, wait:0, ms:Math.round(performance.now()-start), status:response.status, result}));
    };
    for (const mode of ["delayed", "busy", "missing"]) {
      const tags = mode === "busy" ? ["header", "banner"] : ["header", "banner", "links"];
      await Promise.all(tags.map(tag => check("/" + tag + "/" + mode, mode)));
    }
    await Promise.all(["/icon", "/text", "/nav", "/only"].map(path => check(path, path === "/only" ? "missing" : "delayed")));
    await Promise.all(["/split", "/aria", "/alt", "/comic"].map(path => check(path, path === "/comic" ? "comic" : "delayed")));
    await Promise.all(["/action", "/title", "/titled", "/named"].map(path => check(path, "delayed")));
    const paths = Object.keys(pages);
    while (paths.length) await Promise.all(paths.splice(0, 4).map(path => check(path, "page")));
  });

  test(edition + ": chapter text beside promotion-only articles survives both marker placements", async t => {
    const renderer = new Renderer(12000, 4, undefined, undefined, undefined, edition);
    const key = randomBytes(32).toString("hex");
    const service = createRenderServer(renderer, 12000, key);
    const hits = [];
    const ad = '<a rel="sponsored" href="/promo">广告</a>';
    const paragraph = '<p>春日山谷，微風輕拂樹梢。</p>';
    const image = '<img width="48" height="28" src="data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22/%3E">';
    const site = createServer((req, res) => {
      if (req.url === "/favicon.ico") return res.writeHead(404).end();
      hits.push([req.method, req.url]);
      res.setHeader("Content-Type", "text/html;charset=utf-8");
      if (req.url === "/ad-only") return res.end(`<article>${ad}</article>`);
      if (req.url === "/mixed-text" || req.url === "/mixed-image") {
        // An unrelated busy sibling must not override genuine article content.
        const content = req.url === "/mixed-text" ? paragraph : image;
        return res.end(`<article>${ad}${content}</article><div aria-busy="true">加载中…</div>`);
      }
      const [, marker, timing] = req.url.split("/");
      const cls = marker === "wrapper" ? ' class="sponsored"' : "";
      const body = timing === "static" ? paragraph :
        `<script>setTimeout(()=>document.body.insertAdjacentHTML("beforeend",${JSON.stringify(paragraph)}),1200)</script>`;
      res.end(`<!doctype html><body><article${cls}>${ad}</article>${body}</body>`);
    });
    t.after(async () => {
      await renderer.close();
      for (const server of [site, service]) { server.closeAllConnections(); server.close(); }
    });
    const [origin, api] = await Promise.all([site, service].map(async server => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      return "http://127.0.0.1:" + server.address().port;
    }));
    const check = async path => {
      const start = performance.now();
      const response = await fetch(api + "/render.html", {
        method: "POST", headers: { "x-webview-interactive-token": key },
        body: JSON.stringify({ url: origin + path, purpose: "chapter", wait_ms: 0 }),
      });
      const requests = hits.filter(([,url]) => url === path);
      assert.deepEqual(requests, [["GET", path]]);
      if (path === "/ad-only") {
        assert.equal(response.status, 504);
        assert.equal((await response.json()).error, "render_timeout");
        return;
      }
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-webview-status"), "200");
      const html = (await response.text()).replace(/<script\b[^>]*>.*?<\/script>/gis, "");
      const result = path === "/mixed-image" ? image : paragraph;
      assert.ok(html.includes(ad) && html.includes(result), html);
      t.diagnostic(JSON.stringify({edition, path, requests, wait:0, ms:Math.round(performance.now()-start), status:response.status, result}));
    };
    await Promise.all(["link", "wrapper"].flatMap(marker => ["static", "delayed"].map(timing => check(`/${marker}/${timing}`))));
    await Promise.all(["/mixed-text", "/mixed-image", "/ad-only"].map(check));
  });

  test(edition + ": a sponsored sibling cannot mask the main result", async t => {
    const renderer = new Renderer(12000, 4, undefined, undefined, undefined, edition);
    const requests = [];
    const article = '<article><a href="/book">简体與繁體书名</a></article>';
    const paragraph = '<p>春日山谷，微風輕拂樹梢。</p>';
    const ad = '<a rel="sponsored" href="/promo">广告</a>';
    const site = createServer((req, res) => {
      requests.push([req.method, req.url]);
      res.setHeader("Content-Type", "text/html;charset=utf-8");
      const [, wrapper, purpose] = req.url.split("/");
      if (wrapper === "landmark") {
        return res.end(`<article aria-busy="true">加载中…</article><main hidden>Old</main>
          <div role="main"><a href="/next" rel="next"><img width="48" height="28"
          src="data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22/%3E"></a></div>`);
      }
      if (wrapper === "articles") {
        return res.end(`<article>${ad}</article><article class="sponsored" aria-busy="true">加载中…</article>${article}`);
      }
      if (wrapper === "body") return res.end(`<article class="sponsored">${ad}</article>${paragraph}`);
      if (!["article", "div"].includes(wrapper)) return res.writeHead(404).end();
      const result = purpose === "search" ? article : paragraph;
      res.end(`<!doctype html><${wrapper} class="sponsored">${ad}</${wrapper}><main id="result"></main>
        <script>setTimeout(()=>document.querySelector("main").innerHTML=${JSON.stringify(result)},1200)</script>`);
    });
    t.after(async () => {
      await renderer.close();
      site.closeAllConnections();
      site.close();
    });
    site.listen(0, "127.0.0.1");
    await once(site, "listening");
    const check = async (wrapper, purpose) => {
      const start = performance.now();
      const path = `/${wrapper}/${purpose}`;
      const method = purpose === "search" ? "POST" : "GET";
      const page = await renderer.render({
        url: new URL(path, "http://127.0.0.1:" + site.address().port), purpose, wait: 0,
        headers: {}, method, body: method === "POST" ? "q=fixture" : undefined,
      }, new AbortController().signal);
      assert.equal(page.status, 200);
      assert.deepEqual(requests.filter(([,url]) => url === path), [[method, path]]);
      const html = page.html.replace(/<script\b[^>]*>.*?<\/script>/gis, "");
      if (wrapper === "landmark") return assert.match(html, /<div role="main"><a href="\/next" rel="next"><img/);
      if (wrapper === "articles") return assert.ok(html.includes(article));
      if (wrapper === "body") return assert.ok(html.includes(paragraph));
      const result = html.match(/<main id="result">(.*?)<\/main>/s)?.[1];
      assert.equal(result, purpose === "search" ? article : paragraph);
      t.diagnostic(JSON.stringify({edition, wrapper, purpose, method, wait:0, ms:Math.round(performance.now()-start), result}));
    };
    await Promise.all(["article", "div"].flatMap(tag => ["search", "chapter"].map(p => check(tag, p))));
    await Promise.all([check("landmark","chapter"), check("articles","search"), check("body","chapter")]);
  });

  test(edition + ": promotional nodes cannot finish a pending fetch or timer", async t => {
    const renderer = new Renderer(12000, 4, undefined, undefined, undefined, edition);
    const requests = [];
    const article = '<article><a href="/book">简体與繁體书名</a></article>';
    const paragraph = '<p>春日山谷，微風輕拂樹梢。</p>';
    const image = '<img width="48" height="28" src="data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22/%3E">';
    const site = createServer((req, res) => {
      requests.push([req.method, req.url]);
      if (req.url.startsWith("/slow/")) return setTimeout(() => res.end("ready"), 3500);
      res.setHeader("Content-Type", "text/html;charset=utf-8");
      if (req.url === "/comic") return res.end('<main><a href="/next">' + image + '</a></main>');
      const [, mode, purpose] = req.url.split("/");
      const search = purpose === "search";
      const ad = search ? '<a class="banner" aria-label="广告" href="/promo">广告</a>' :
        '<a href="/promo">' + image.replace("<img", '<img alt="广告"') + '</a>';
      const insert = 'document.getElementById("result").innerHTML=' + JSON.stringify(search ? article : paragraph);
      const script = mode === "fetch" ? `fetch("/slow/${purpose}").then(r=>r.text()).then(()=>${insert})` :
        `setTimeout(()=>${insert},2600)`;
      res.end(`<main>${ad}<div id="result"></div><script>${script}</script></main>`);
    });
    t.after(async () => {
      await renderer.close();
      site.closeAllConnections();
      site.close();
    });
    site.listen(0, "127.0.0.1");
    await once(site, "listening");
    const render = async (path, purpose) => {
      const search = purpose === "search";
      const page = await renderer.render({
        url: new URL(path, "http://127.0.0.1:" + site.address().port), purpose, wait: 0,
        headers: {}, method: search ? "POST" : "GET", body: search ? "q=fixture" : undefined,
      }, new AbortController().signal);
      assert.equal(page.status, 200);
      assert.deepEqual(requests.filter(([,url]) => url === path), [[search ? "POST" : "GET", path]]);
      return page.html.replace(/<script\b[^>]*>.*?<\/script>/gis, "");
    };
    assert.match(await render("/comic", "chapter"), /<a href="\/next"><img/);
    for (const mode of ["fetch", "timer"]) {
      requests.length = 0;
      await Promise.all(["search", "chapter"].map(async purpose => {
        const start = performance.now();
        const html = await render(`/${mode}/${purpose}`, purpose);
        const result = html.match(/<div id="result">(.*?)<\/div>/s)?.[1];
        assert.equal(result, purpose === "search" ? article : paragraph);
        assert.equal(requests.filter(([,url]) => url === "/slow/" + purpose).length, mode === "fetch" ? 1 : 0);
        t.diagnostic(JSON.stringify({edition, mode, purpose, wait:0, ms:Math.round(performance.now()-start), result}));
      }));
    }
  });

  test(edition + ": pending results outrank banners, and explicit empty searches settle", async t => {
    const renderer = new Renderer(8000, 3, undefined, undefined, undefined, edition);
    const calls = [];
    const image = '<img width="48" height="28" src="data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22/%3E">';
    const link = '<article><a href="/book">简体與繁體书名</a></article>';
    const paragraph = '<p>春日山谷，微風輕拂樹梢。</p>';
    const site = createServer((req, res) => {
      res.setHeader("Content-Type", "text/html;charset=utf-8");
      const path = req.url;
      if (path === "/favicon.ico") return res.end();
      calls.push([path, req.method]);
      if (path === "/image") return res.end('<main>' + image + '</main>');
      if (path === "/h2" || path === "/div") {
        const tag = path.slice(1);
        return res.end(`<main><${tag}>没有找到相关书籍</${tag}></main>`);
      }
      const chapter = path === "/chapter";
      const initial = path === "/heading" ? "<h2>搜索结果</h2>" :
        `<a href="/promo">${chapter ? image : "广告"}</a>加载中…`;
      res.end(`<main>${initial}</main><script>
        setTimeout(() => document.querySelector("main").innerHTML =
          ${JSON.stringify(chapter ? paragraph : link)}, 1800)</script>`);
    });
    t.after(async () => {
      await renderer.close();
      site.closeAllConnections();
      site.close();
    });
    site.listen(0, "127.0.0.1");
    await once(site, "listening");
    const check = async (path, purpose, expected) => {
      const page = await renderer.render({
        url: new URL(path, "http://127.0.0.1:" + site.address().port), purpose, wait: 0,
        headers: {}, method: "POST", body: "q=test",
      }, new AbortController().signal);
      assert.equal(page.status, 200);
      assert.equal(page.html.match(/<main>(.*?)<\/main>/s)?.[1], expected);
      assert.deepEqual(calls.filter(([url]) => url === path), [[path, "POST"]]);
    };
    await Promise.all([check("/search","search",link), check("/chapter","chapter",paragraph),
      check("/heading","search",link)]);
    await Promise.all([check("/image","chapter",image), check("/h2","search","<h2>没有找到相关书籍</h2>"),
      check("/div","search","<div>没有找到相关书籍</div>")]);
  });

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
    assert.deepEqual(await (await request("/capabilities")).json(),{version:2,edition,timeout_ms:10000,single_submission:true});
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
