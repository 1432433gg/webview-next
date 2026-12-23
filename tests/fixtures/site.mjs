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
    if (pathname === "/empty-update") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end('<script>setTimeout(() => { document.body.innerHTML = "<main><a href=/book>Delayed book</a></main>" }, 400)</script>');
      return;
    }
    if (pathname === "/empty-navigate") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end('<script>location.replace("/search-ready")</script>');
      return;
    }
    if (pathname === "/empty-history") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end('<script>setTimeout(() => { history.replaceState(null, "", "/search-ready"); document.body.innerHTML = "<main><a href=/book>History book</a></main>" }, 400)</script>');
      return;
    }
    if (pathname === "/search-ready" || pathname === "/search-no-matches") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(pathname === "/search-ready" ? '<main><a href="/book">Navigated book</a></main>' : '<main>No books matched</main>');
      return;
    }
    if (pathname === "/no-matches-box" || pathname === "/no-matches-contents") {
      res.writeHead(200, { "content-type": "text/html" });
      const style = pathname === "/no-matches-contents" ? "<style>body { display: contents; }</style>" : "";
      res.end(style + "<main><h1>No matches found</h1><p>Try another keyword.</p></main>");
      return;
    }
    if (pathname === "/contents-text" || pathname === "/contents-hidden") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(`<style>body, main { display: contents; }</style><main>${
        pathname === "/contents-text" ? "Visible text directly in a boxless container" : `
          <span style="display: none">Hidden by display</span>
          <span style="visibility: hidden">Hidden by visibility</span>
          <span style="opacity: 0">Hidden by opacity</span>
          <!-- Hidden comment -->
          <script>void "Script-only text"</script>`
      }</main>`);
      return;
    }
    if (pathname === "/empty-still" || pathname === "/empty-loading") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(pathname === "/empty-loading" ? '<script>fetch("/slow")</script>' : '<script>void 0</script>');
      return;
    }
    if (pathname === "/image-only" || pathname === "/controls-only") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(pathname === "/image-only"
        ? '<img width="40" height="60" src="data:image/svg+xml,%3Csvg%20xmlns=%22http://www.w3.org/2000/svg%22/%3E">'
        : '<input aria-label="Search">');
      return;
    }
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
    if (pathname === "/single-submit") {
      res.writeHead(Number(searchParams.get("code")), { location: "/post" }).end();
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
