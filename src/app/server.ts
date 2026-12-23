import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { timingSafeEqual } from "node:crypto";
import { readJson, readRenderRequest, RenderError } from "../api/protocol.js";
import type { Renderer } from "../render/renderer.js";
import type { RenderedPage } from "../render/verification.js";
import type { SourceScope } from "../render/verified-contexts.js";

function sourceScope(req: IncomingMessage): SourceScope {
  const scope = {
    user: req.headers["x-webview-user"],
    source: req.headers["x-webview-source"],
    revision: req.headers["x-webview-revision"],
  };
  if (typeof scope.user !== "string" || typeof scope.source !== "string" ||
      typeof scope.revision !== "string" ||
      ![scope.user, scope.source, scope.revision].every(value => /^[a-f0-9]{64}$/.test(value))) {
    throw new RenderError(400, "invalid_verification_scope");
  }
  return { user: scope.user, source: scope.source, revision: scope.revision };
}

function json(res: ServerResponse, status: number, payload: object) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(payload));
}

function rendered(res: ServerResponse, page: RenderedPage) {
  res.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "x-webview-final-url": encodeURIComponent(page.url),
    "x-webview-status": String(page.status),
    ...(page.challenged ? { "x-webview-result": "verification_required" } : {}),
  });
  res.end(page.html);
}

export function createRenderServer(renderer: Renderer, timeout: number, verificationToken = "") {
  return createServer({ requestTimeout: timeout, headersTimeout: timeout }, async (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      json(res, 200, { status: "ok" });
      return;
    }
    const capabilities = req.url === "/capabilities";
    const invalidate = req.url === "/verification/invalidate";
    const session = /^\/verification\/([a-f0-9-]{36})\/(frame|input|result|accept|close)$/.exec(req.url ?? "");
    const workspace = req.url === "/verification/start";
    const scoped = req.url === "/verification/render";
    const status = req.url === "/verification/status";
    if (req.url !== "/render.html" && !session && !workspace && !scoped && !status && !capabilities && !invalidate) {
      json(res, 404, { error: "not_found" });
      return;
    }
    if (req.method !== "POST") {
      res.setHeader("allow", "POST");
      json(res, 405, { error: "method_not_allowed" });
      return;
    }

    const provided = Buffer.from(String(req.headers["x-webview-interactive-token"] ?? ""));
    const expected = Buffer.from(verificationToken);
    const authorized = expected.length >= 32 && expected.length === provided.length &&
      timingSafeEqual(provided, expected);
    const client = new AbortController();
    res.once("close", () => client.abort());
    try {
      if (!authorized) {
        throw new RenderError(404, "not_found");
      }
      if (capabilities) {
        json(res, 200, { version: 2, edition: renderer.edition, timeout_ms: timeout, single_submission: true });
        return;
      }
      if (invalidate) {
        await renderer.invalidate(sourceScope(req));
        json(res, 200, { cleared: true });
        return;
      }
      if (session && renderer.edition !== "full") throw new RenderError(404, "not_found");
      if (session?.[1]) {
        const id = session[1];
        const operation = session[2];
        switch (operation) {
          case "frame":
            json(res, 200, await renderer.verification.frame(id));
            break;
          case "input":
            await renderer.verification.input(id, await readJson(req, 4096));
            json(res, 200, { accepted: true });
            break;
          case "result": {
            const result = await renderer.verification.result(id);
            if (result) rendered(res, result);
            else json(res, 202, { status: "verification_required" });
            break;
          }
          case "accept":
            await renderer.verification.accept(id);
            json(res, 200, { verified: true });
            break;
          case "close":
            await renderer.verification.close(id);
            json(res, 200, { closed: true });
            break;
        }
        return;
      }
      if (status) {
        json(res, 200, { active: await renderer.hasVerifiedSource(sourceScope(req)) });
        return;
      }
      const input = await readRenderRequest(req, timeout);
      const options = workspace || scoped ? { scope: sourceScope(req), interactive: workspace && renderer.edition === "full" } : undefined;
      const page = await renderer.render(input, client.signal, options);
      if ("sessionId" in page) {
        res.once("close", () => {
          if (!res.writableFinished) void renderer.verification.close(page.sessionId);
        });
        if (res.destroyed) {
          await renderer.verification.close(page.sessionId);
          return;
        }
        json(res, 202, { status: "verification_required", ...page });
      } else {
        rendered(res, page);
      }
    } catch (error) {
      const failure = error instanceof RenderError ? error : new RenderError(500, "internal_error");
      if (failure.status >= 500) {
        console.error(JSON.stringify({ event: "render_failed", error: failure.code, ...failure.diagnostics }));
      }
      if (!res.destroyed) {
        json(res, failure.status, { error: failure.code });
      }
    }
  });
}
