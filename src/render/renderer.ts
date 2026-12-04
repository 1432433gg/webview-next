import { setTimeout as wait } from "node:timers/promises";
import {
  chromium, errors, type APIResponse, type Browser, type BrowserContext, type Page,
} from "playwright";
import { httpUrl, RenderError, type RenderRequest } from "../api/protocol.js";
import { VerificationSessions, viewport, type RenderedPage } from "./verification.js";
import { VerifiedContexts, type SourceScope } from "./verified-contexts.js";

const redirects = new Set([301, 302, 303, 307, 308]);

async function navigateResponse(
  context: BrowserContext,
  input: RenderRequest,
  signal: AbortSignal,
  isolateRedirect?: () => Promise<BrowserContext>,
) {
  let url = input.url;
  let method = input.method;
  let body = input.body;
  let isolated = false;
  const originHeaders = { ...input.headers };
  delete originHeaders.cookie;

  for (let hop = 0; hop <= 10; hop++) {
    signal.throwIfAborted();
    if (!isolated && url.origin !== input.url.origin) {
      if (!isolateRedirect) throw new RenderError(502, "verification_origin_changed");
      // Continue at this hop in a fresh context, without sending the first request again.
      context = await isolateRedirect();
      isolated = true;
      signal.throwIfAborted();
    }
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
  private readonly verifying = new Set<string>();
  private closing = false;

  constructor(
    private readonly timeout: number,
    private readonly capacity: number,
    private readonly launch: () => Promise<Browser> = () => chromium.launch({
      chromiumSandbox: true,
      executablePath: process.env.CHROMIUM_EXECUTABLE_PATH,
      timeout,
    }),
    readonly verification = new VerificationSessions(),
    private readonly verified = new VerifiedContexts(),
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
    this.closing = true;
    await this.verification.closeAll();
    await this.verified.close();
    await this.browser?.then(browser => browser.close(), () => undefined);
  }

  hasVerifiedSource(scope: SourceScope): Promise<boolean> {
    return this.verified.has(scope);
  }

  async render(input: RenderRequest, clientSignal: AbortSignal, options?: { scope: SourceScope; interactive: boolean }):
    Promise<RenderedPage | { sessionId: string; origin: string }> {
    if (this.closing) throw new RenderError(503, "renderer_unavailable");
    if (this.active >= this.capacity) {
      throw new RenderError(503, "renderer_busy");
    }
    const interactive = options?.interactive ?? false;
    const owner = interactive ? options?.scope.user : undefined;
    if (owner && this.verifying.has(owner)) {
      throw new RenderError(409, "verification_already_running");
    }
    if (owner && this.verifying.size >= Math.max(1, this.capacity - 1)) {
      throw new RenderError(503, "verification_busy");
    }
    if (owner) this.verifying.add(owner);
    this.active++;
    const timeout = AbortSignal.timeout(this.timeout);
    const signal = AbortSignal.any([timeout, clientSignal]);
    let context: BrowserContext | undefined;
    let redirectContext: BrowserContext | undefined;
    let closingRedirect: Promise<void> | undefined;
    let page: Page | undefined;
    let lease: Awaited<ReturnType<VerifiedContexts["borrow"]>>;
    let stage = "browser";
    let closing: Promise<void> | undefined;
    let retained = false;
    let promoted = false;
    let released = false;
    const closeContext = async () => {
      closingRedirect ??= redirectContext?.close().catch(() => undefined);
      if (lease || promoted) {
        closing ??= page?.close().catch(() => undefined);
      } else {
        closing ??= context?.close().catch(() => undefined);
      }
      await Promise.all([closing, closingRedirect]);
    };
    const release = async () => {
      if (released) return;
      released = true;
      await closeContext();
      lease?.release();
      if (owner) this.verifying.delete(owner);
      this.active--;
    };
    signal.addEventListener("abort", closeContext, { once: true });
    try {
      if (options && !interactive) {
        lease = await this.verified.borrow(options.scope, input.url.origin);
      }
      const browser = await this.getBrowser();
      signal.throwIfAborted();
      context = lease?.context ?? await browser.newContext({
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
      if (!lease && cookies.length) {
        await context.addCookies(cookies);
      }

      stage = "navigation";
      const isolateRedirect = async () => {
        redirectContext = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block" });
        redirectContext.setDefaultTimeout(this.timeout);
        return redirectContext;
      };
      const { response, url } = await navigateResponse(context, input, signal, interactive ? undefined : isolateRedirect);
      const origin = interactive || (lease && !redirectContext) ? input.url.origin : undefined;
      const target = await (redirectContext ?? context).newPage();
      page = target;
      const closePopup = (other: Page) => {
        if (other !== target) void other.close().catch(() => undefined);
      };
      if (origin) {
        // Keep new windows out of the retained interaction and enforce HTTP(S) on document requests.
        await target.route("**/*", route => {
          if (!route.request().isNavigationRequest()) return route.continue();
          try {
            const next = httpUrl(route.request().url());
            if (next.origin !== origin && route.request().frame() === target.mainFrame()) {
              return route.abort();
            }
            return route.continue();
          } catch {
            return route.abort();
          }
        });
      }
      if (interactive) context.on("page", closePopup);
      const actualUrl = new URL(url);
      actualUrl.hash = "";
      const firstDocument = async (route: import("playwright").Route) => {
        try {
          await route.fulfill(await documentResponse(response));
        } catch {
          await route.abort().catch(() => undefined);
        }
      };
      await target.route(candidate => candidate.href === actualUrl.href, firstDocument, { times: 1 });
      let status = response.status();
      let challenged = response.headers()["cf-mitigated"]?.trim().toLowerCase() === "challenge";
      let documentUrl = url.href;
      let revision = 0;
      target.on("response", next => {
        const request = next.request();
        if (request.isNavigationRequest() && request.frame() === target.mainFrame()) {
          status = next.status();
          challenged = next.headers()["cf-mitigated"]?.trim().toLowerCase() === "challenge";
          documentUrl = next.url();
          revision++;
        }
      });
      await target.goto(url.href, { waitUntil: "domcontentloaded" });
      const sameDocument = () => {
        const current = httpUrl(target.url());
        const observed = httpUrl(documentUrl);
        current.hash = observed.hash = "";
        return current.href === observed.href;
      };
      const unsettled = () => challenged || (interactive && (!sameDocument() || redirects.has(status)));
      if (unsettled()) {
        const grace = Math.min(1800, Math.max(0, this.timeout - input.wait - 400));
        const until = Date.now() + grace;
        while (unsettled() && Date.now() < until) await wait(100, undefined, { signal });
      }
      let ranScript = false;
      const renderDocument = async (): Promise<RenderedPage> => {
        const pending = () => ({ html: "", url: target.url(), status, challenged: true });
        if (origin && httpUrl(target.url()).origin !== origin) {
          throw new RenderError(502, "verification_origin_changed");
        }
        if (unsettled()) return pending();
        const generation = revision;
        if (interactive) {
          await target.waitForLoadState("domcontentloaded", { timeout: 2500 });
          if (generation !== revision || !sameDocument()) return pending();
        }
        if (!ranScript && input.script?.trim()) {
          ranScript = true;
          await target.evaluate(input.script);
        }
        const html = await target.content();
        if (interactive && (generation !== revision || !sameDocument())) return pending();
        if (!html.trim()) throw new RenderError(502, "empty_document");
        return { html, url: target.url(), status, challenged };
      };
      stage = "script";
      if (!challenged && input.script?.trim()) {
        ranScript = true;
        await target.evaluate(input.script);
      }
      stage = "document";
      await wait(input.wait, undefined, { signal });
      signal.throwIfAborted();
      const document = await renderDocument();
      signal.throwIfAborted();
      if (interactive && document.challenged && options) {
        const scopedContext = context;
        const sessionId = this.verification.keep(target, release, renderDocument, async () => {
          if (httpUrl(target.url()).origin !== input.url.origin) {
            throw new RenderError(502, "verification_origin_changed");
          }
          scopedContext.off("page", closePopup);
          await this.verified.save(options.scope, input.url.origin, scopedContext);
          promoted = true;
        });
        retained = true;
        return { sessionId, origin: input.url.origin };
      }
      if (!document.challenged) return document;
      const html = await target.content();
      if (!redirectContext) await lease?.invalidate();
      return { ...document, html };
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
