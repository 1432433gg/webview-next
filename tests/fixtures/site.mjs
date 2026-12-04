import { createServer } from "node:http";

export function fixture(redirectOrigin = () => undefined) {
  const hits = [];
  const site = createServer(async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, "http://localhost");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = {
      path: pathname, method: req.method, cookie: req.headers.cookie ?? "",
      custom: req.headers["x-test"] ?? "", contentType: req.headers["content-type"] ?? "",
      body: Buffer.concat(chunks).toString(),
    };
    hits.push(request);
    if (pathname === "/slow") return;
    if (pathname === "/verify" || pathname === "/verify-auto") {
      if (request.cookie.includes("fixtureClearance=confirmed")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end("<main>Verified fixture content</main>");
        return;
      }
      res.writeHead(403, {
        "cf-mitigated": "challenge",
        "content-type": "text/html; charset=utf-8",
        "set-cookie": "fixtureSession=retained; Path=/; HttpOnly",
      });
      res.end(`<!doctype html><main>
        <form action="/verified" method="post">
          <input autofocus name="answer" aria-label="Fixture input">
          <button>Continue</button>
        </form>
      </main>${pathname === "/verify-auto" ? '<script>setTimeout(() => location.href = "/verified", 150)</script>' : ''}`);
      return;
    }
    if (pathname === "/verified") {
      const authorized = request.cookie.includes("fixtureSession=retained") &&
        (request.method === "GET" || request.body === "answer=fixture");
      res.writeHead(authorized ? 200 : 403, {
        "content-type": "text/html; charset=utf-8",
        ...(authorized ? { "set-cookie": "fixtureClearance=confirmed; Path=/; HttpOnly" } : {}),
      });
      res.end(authorized ? "<main>Verified fixture content</main>" : "<main>Verification failed</main>");
      return;
    }
    if (pathname === "/redirect") {
      res.writeHead(302, { location: "/nested/page?redirected=yes" }).end();
      return;
    }
    if (pathname === "/redirect-post") {
      res.writeHead(307, { location: "/post" }).end();
      return;
    }
    if (pathname === "/cross-redirect-303" || pathname === "/cross-redirect-307") {
      res.writeHead(Number(pathname.slice(-3)), { location: `${redirectOrigin()}/inspect` }).end();
      return;
    }
    if (pathname === "/round-trip-start") {
      res.writeHead(307, { location: `${redirectOrigin()}/round-trip-relay?${searchParams}` }).end();
      return;
    }
    if (pathname === "/round-trip-relay") {
      const status = searchParams.get("rewrite") === "true" ? 302 : 307;
      res.writeHead(status, { location: `${redirectOrigin()}/round-trip-return` }).end();
      return;
    }
    if (pathname === "/round-trip-return") {
      const authorized = request.custom === "round-trip-marker";
      res.writeHead(authorized ? 200 : 403, { "content-type": "text/html; charset=utf-8" });
      res.end(authorized ? "<main>Returned to source</main>" : "<main>Missing source header</main>");
      return;
    }
    if (pathname === "/cross-origin") {
      res.writeHead(302, { location: `http://localhost:${site.address().port}/inspect` }).end();
      return;
    }
    if (pathname === "/nested/content") {
      res.end("relative content");
      return;
    }
    const payload = JSON.stringify(request).replaceAll("<", "\\u003c");
    res.writeHead(pathname === "/missing" ? 404 : 200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><main></main><script>
      const data = ${payload};
      document.querySelector("main").textContent = [data.method, data.body, data.custom, data.cookie].join("|");
      if (location.pathname === "/nested/page") {
        fetch("./content").then(r => r.text()).then(text => {
          const p = document.createElement("p"); p.textContent = text; document.body.append(p);
        });
      }
      setTimeout(() => document.body.setAttribute("data-ready", "timer-finished"), 80);
    </script>`);
  });
  return { site, hits };
}
