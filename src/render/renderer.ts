import { setTimeout as wait } from "node:timers/promises";
import {
  chromium, errors, type APIResponse, type Browser, type BrowserContext,
} from "playwright";
import { httpUrl, RenderError, type RenderRequest } from "../api/protocol.js";
import { VerificationSessions, viewport, type RenderedPage } from "./verification.js";

const redirects = new Set([301, 302, 303, 307, 308]);

async function navigateResponse(context: BrowserContext, input: RenderRequest, signal: AbortSignal) {
  let url = input.url;
  let method = input.method;
  let body = input.body;
  const originHeaders = { ...input.headers };
  delete originHeaders.cookie;

  for (let hop = 0; hop <= 10; hop++) {
    signal.throwIfAborted();
    const headers = url.origin === input.url.origin ? { ...originHeaders } : {};
    const response = await context.request.fetch(url.href, {
      method, headers, data: body, maxRedirects: 0,
    });
    const status = response.status();
    const location = response.headers().location;
    if (!redirects.has(status) || !location) {
      return { response, url };
    }
    await response.dispose();
    if (method === "POST" && [301, 302, 303].includes(status)) {
      delete originHeaders["content-type"];
      method = "GET";
      body = undefined;
    }
    try {
      url = httpUrl(location, url);
    } catch {
      throw new RenderError(502, "invalid_site_redirect");
    }
  }
  throw new RenderError(502, "too_many_site_redirects");
}

export class Renderer {
  private browser?: Promise<Browser>;
  private active = 0;

  constructor(
    private readonly timeout: number,
    private readonly capacity: number,
    private readonly launch: () => Promise<Browser> = () => chromium.launch({
      chromiumSandbox: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
      timeout,
    }),
    readonly verification = new VerificationSessions(),
  ) {}

  private getBrowser(): Promise<Browser> {
    this.browser ??= this.launch().then(browser => {
      browser.once("disconnected", () => { this.browser = undefined; });
      return browser;
    }).catch(() => {
      this.browser = undefined;
      throw new RenderError(503, "browser_unavailable");
    });
    return this.browser;
  }

  async close(): Promise<void> {
    await this.verification.closeAll();
    await this.browser?.then(browser => browser.close(), () => undefined);
  }

  async render(input: RenderRequest, clientSignal: AbortSignal, interactive = false):
    Promise<RenderedPage | { sessionId: string; origin: string }> {
    if (this.active >= this.capacity) {
      throw new RenderError(503, "renderer_busy");
    }
    this.active++;
    const timeout = AbortSignal.timeout(this.timeout);
    const signal = AbortSignal.any([timeout, clientSignal]);
    let context: BrowserContext | undefined;
    let stage = "browser";
    let closing: Promise<void> | undefined;
    let retained = false;
    const closeContext = () => {
      closing ??= context?.close().catch(() => undefined);
      return closing;
    };
    const release = async () => {
      await closeContext();
      this.active--;
    };
    signal.addEventListener("abort", closeContext, { once: true });
    try {
      const browser = await this.getBrowser();
      signal.throwIfAborted();
      context = await browser.newContext({
        acceptDownloads: false,
        serviceWorkers: "block",
        userAgent: input.headers["user-agent"],
        ...(interactive ? { viewport, hasTouch: true } : {}),
      });
      signal.throwIfAborted();
      context.setDefaultTimeout(this.timeout);
      const cookies = (input.headers.cookie ?? "").split(";").flatMap(pair => {
        const equals = pair.indexOf("=");
        return equals > 0 ? [{
          name: pair.slice(0, equals).trim(),
          value: pair.slice(equals + 1).trim(),
          url: input.url.origin,
        }] : [];
      });
      if (cookies.length) {
        await context.addCookies(cookies);
      }

      stage = "navigation";
      const { response, url } = await navigateResponse(context, input, signal);
      const page = await context.newPage();
      if (interactive) {
        // Keep new windows out of the retained interaction and enforce HTTP(S) on document requests.
        context.on("page", other => { if (other !== page) void other.close().catch(() => undefined); });
        await page.route("**/*", route => {
          if (!route.request().isNavigationRequest()) return route.continue();
          try {
            httpUrl(route.request().url());
            return route.continue();
          } catch {
            return route.abort();
          }
        });
      }
      const actualUrl = new URL(url);
      actualUrl.hash = "";
      const firstDocument = async (route: import("playwright").Route) => {
        try {
          await route.fulfill(await documentResponse(response));
        } catch {
          await route.abort().catch(() => undefined);
        }
      };
      await page.route(candidate => candidate.href === actualUrl.href, firstDocument, { times: 1 });
      let status = response.status();
      let challenged = response.headers()["cf-mitigated"]?.trim().toLowerCase() === "challenge";
      let documentUrl = url.href;
      let revision = 0;
      page.on("response", next => {
        const request = next.request();
        if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
          status = next.status();
          challenged = next.headers()["cf-mitigated"]?.trim().toLowerCase() === "challenge";
          documentUrl = next.url();
          revision++;
        }
      });
      await page.goto(url.href, { waitUntil: "domcontentloaded" });
      if (challenged) {
        const grace = Math.min(1800, Math.max(0, this.timeout - input.wait - 400));
        const until = Date.now() + grace;
        while (challenged && Date.now() < until) await wait(100, undefined, { signal });
      }
      let ranScript = false;
      const renderDocument = async (): Promise<RenderedPage> => {
        const sameDocument = () => {
          const current = httpUrl(page.url());
          const observed = httpUrl(documentUrl);
          current.hash = observed.hash = "";
          return current.href === observed.href;
        };
        const pending = () => ({ html: "", url: page.url(), status, challenged: true });
        if (challenged || (interactive && (!sameDocument() || redirects.has(status)))) return pending();
        const generation = revision;
        if (interactive) {
          await page.waitForLoadState("domcontentloaded", { timeout: 2500 });
          if (generation !== revision || !sameDocument()) return pending();
        }
        if (!ranScript && input.script?.trim()) {
          ranScript = true;
          await page.evaluate(input.script);
        }
        const html = await page.content();
        if (interactive && (generation !== revision || !sameDocument())) return pending();
        if (!html.trim()) throw new RenderError(502, "empty_document");
        return { html, url: page.url(), status, challenged };
      };
      stage = "script";
      if (!challenged && input.script?.trim()) {
        ranScript = true;
        await page.evaluate(input.script);
      }
      stage = "document";
      await wait(input.wait, undefined, { signal });
      signal.throwIfAborted();
      const document = await renderDocument();
      signal.throwIfAborted();
      if (interactive && document.challenged) {
        const sessionId = this.verification.keep(page, release, renderDocument);
        retained = true;
        return { sessionId, origin: httpUrl(page.url()).origin };
      }
      return document.challenged ? { ...document, html: await page.content() } : document;
    } catch (error) {
      if (clientSignal.aborted) {
        throw new RenderError(499, "client_cancelled");
      }
      if (timeout.aborted || error instanceof errors.TimeoutError) {
        throw new RenderError(504, "render_timeout");
      }
      if (error instanceof RenderError) {
        throw error;
      }
      throw new RenderError(502, stage === "script" ? "script_failed" : `${stage}_failed`);
    } finally {
      signal.removeEventListener("abort", closeContext);
      if (!retained) await release();
    }
  }
}

async function documentResponse(response: APIResponse) {
  const headers = response.headers();
  for (const name of ["content-encoding", "content-length", "set-cookie", "transfer-encoding"]) {
    delete headers[name];
  }
  const body = await response.body();
  await response.dispose();
  return { status: response.status(), headers, body };
}
