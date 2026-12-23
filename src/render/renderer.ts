import { setTimeout as wait } from "node:timers/promises";
import {
  chromium, errors, type APIResponse, type Browser, type BrowserContext, type Page, type Request,
} from "playwright";
import { httpUrl, RenderError, type RenderRequest } from "../api/protocol.js";
import { VerificationSessions, viewport, type RenderedPage } from "./verification.js";
import { VerifiedContexts, type SourceScope } from "./verified-contexts.js";

const redirects = new Set([301, 302, 303, 307, 308]);

async function navigateResponse(
  context: BrowserContext,
  input: RenderRequest,
  signal: AbortSignal,
  deadline: number,
  isolateRedirect: () => Promise<BrowserContext>,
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
      // Continue at this hop in a fresh context, without sending the first request again.
      context = await isolateRedirect();
      isolated = true;
      signal.throwIfAborted();
    }
    const headers = url.origin === input.url.origin ? { ...originHeaders } : {};
    const response = await context.request.fetch(url.href, {
      method, headers, data: body, maxRedirects: 0,
      timeout: Math.max(1, deadline - performance.now()),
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
    } else if (method === "POST" && input.singleSubmission) {
      // A method-preserving redirect would send the same form again, even at a new URL.
      throw new RenderError(502, "form_resubmission_blocked");
    }
    try {
      url = httpUrl(location, url);
    } catch {
      throw new RenderError(502, "invalid_site_redirect");
    }
  }
  throw new RenderError(502, "too_many_site_redirects");
}

function captureDocument(purpose: RenderRequest["purpose"]) {
  const body = document.body;
  const visible = (element: Element) => element.checkVisibility({
    opacityProperty: true, visibilityProperty: true,
  }) && element.getClientRects().length > 0;
  let textChars = 0;
  const signals = () => ({ content: "", links: 0, busy: false, image: false });
  const primary = signals();
  const fallback = signals();
  const siteChrome = "header,nav,footer,aside,[role~=banner i],[role~=navigation i],[role~=contentinfo i],[role~=complementary i]";
  const headings = "h1,h2,h3,h4,h5,h6,[role~=heading i]";
  const controls = "button,select,[role~=button i],[role~=progressbar i],.spinner,.loading";
  const loading = /^(?:加载中|正在加载|載入中|正在載入|请稍候|請稍候|loading|pleasewait)[.…!！]*$/i;
  const noMatches = /^(?:(?:没有找到|沒有找到|未找到|暂无|暫無)(?:相关|相關)?(?:书籍|書籍|作品|小说|小說|搜索结果|搜尋結果)|no(?:books?matched|results|matches))[。.!！]*$/i;
  // Keep promotions in the returned DOM, but never count their text, links
  // or decoded images as evidence that the requested content has arrived.
  const promoLabel = /^(?:广告|廣告|推广|推廣|赞助|贊助|ads?|advertisement|sponsored|promotion)$/i;
  const promoContainer = ".ad,.ads,.advertisement,.sponsored,.promo,.adsbygoogle,[data-ad],[data-ad-slot],a[rel~=sponsored i],a.banner";
  const promotional = (element: Element) => {
    if (element.closest(promoContainer)) return true;
    const link = element.closest("a[href]");
    if (link instanceof HTMLAnchorElement && /^\/(?:ads?|advertising|promo|promotion)(?:\/|$)/i.test(link.pathname)) return true;
    for (let node: Element | null = element; node && node !== body; node = node.parentElement) {
      for (const attr of ["aria-label", "alt", "title"]) {
        const label = node.getAttribute(attr);
        if (label && promoLabel.test(label.trim())) return true;
      }
    }
    return false;
  };
  // Classify the entire link once per snapshot. A label on one descendant
  // also describes its siblings, including a decoded arrow with empty alt.
  const navigation = new Map<Element, boolean>();
  // Match a command at the start of a label. Short direction/unit pairs
  // can also span two unrelated words in a comic description.
  const chapterCommand = (value: string | null | undefined) => {
    const text = value?.replace(/[\u200b-\u200d\ufeff]/g, "").replace(/^[\s\p{P}\p{S}]+/u, "");
    if (!text) return false;
    // Permit split labels, action verbs and a delimited or numbered title.
    const chinese = text.replace(/^(?:点击|點擊)\s*/, "")
      .replace(/^(?:阅读|閱讀|跳[转轉]到?|前往|翻到|[转轉]到|[进進]入|查看|返回)\s*/, "");
    const command = /^(?:[上下前后後]\s*(?:一\s*)?[章節节話话回頁页]|目\s*[录錄]|章\s*[節节]\s*列\s*表)/.exec(chinese);
    if (command) {
      const suffix = chinese.slice(command[0].length);
      return !suffix || /^(?:[\s\p{P}\p{S}]|第[0-9０-９一二三四五六七八九十百千零〇])/u.test(suffix);
    }
    const english = text.replace(/^(?:click\s+to\s+)?(?:go\s+to|jump\s+to|read|open|view)\s+(?:the\s+)?/i, "");
    return /^(?:next|prev(?:ious)?)\s*(?:chapter|page)(?=$|[\s\p{P}\p{S}]|\d)/iu.test(english) ||
      /^(?:next|prev(?:ious)?)(?:[\s\p{P}\p{S}]*$|\s*[:：])/iu.test(english);
  };
  const chapterControl = (link: Element) => {
    const cached = navigation.get(link);
    if (cached !== undefined) return cached;
    const labeled = (el: Element) => chapterCommand(el.getAttribute("aria-label")) ||
      chapterCommand(el.getAttribute("alt")) || chapterCommand(el.getAttribute("title")) ||
      chapterCommand(el.getAttribute("aria-labelledby")?.split(/\s+/).map(id => document.getElementById(id)?.textContent).join(" "));
    const result = labeled(link) || chapterCommand(link instanceof HTMLElement ? link.innerText : link.textContent) ||
      Array.from(link.querySelectorAll("img,[aria-label],[aria-labelledby],[title]")).some(labeled);
    navigation.set(link, result);
    return result;
  };
  // Exclude site landmarks at both levels. Otherwise a header can supply a
  // fake main region, a home link, a logo or an unrelated loading indicator.
  const eligible = (el: Element) => {
    if (el.closest(siteChrome + ",[hidden],[inert]") || promotional(el)) return false;
    // A home logo or a chapter navigation link may sit outside any landmark.
    if (purpose === "chapter") {
      const link = el.closest("a,[role~=link i]");
      if (link && chapterControl(link)) return false;
      if (link instanceof HTMLAnchorElement) {
        if (link.origin === location.origin && link.pathname === "/" && !link.search) return false;
        if (/(?:^|\s)(?:home|up|index|contents)(?:\s|$)/i.test(link.rel)) return false;
        // A comic page can itself be the link to the next page.
        if (!(el instanceof HTMLImageElement) && /(?:^|\s)(?:prev|next)(?:\s|$)/i.test(link.rel)) return false;
      }
    }
    return true;
  };
  // A main landmark owns the result even while empty. Without one, collect
  // article and body signals separately until promotions have been filtered.
  const regions = (selector: string) => Array.from(body?.querySelectorAll(selector) ?? []).filter(el =>
    eligible(el) && (visible(el) || getComputedStyle(el).display === "contents"));
  const mains = regions("main,[role~=main i]");
  const selected = new Set(mains.length ? mains : regions("article"));
  const regionOf = (el: Element) => {
    if (!eligible(el)) return;
    for (let node: Element | null = el; node; node = node.parentElement) {
      if (selected.has(node)) return primary;
    }
    if (!mains.length) return fallback;
  };
  if (body) {
    const textNodes = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    for (let node = textNodes.nextNode(); node; node = textNodes.nextNode()) {
      const text = node.textContent?.replace(/[\s\u200b-\u200d\ufeff]/g, "");
      const parent = node.parentElement;
      if (!text || !parent || parent.closest("script, style, template, noscript")) continue;
      if (getComputedStyle(parent).visibility !== "visible") continue;

      // Text can have a layout box even when its container uses display: contents.
      range.selectNodeContents(node);
      if (!Array.from(range.getClientRects()).some(rect => rect.width > 0 && rect.height > 0)) continue;
      let box = parent;
      while (box.parentElement && getComputedStyle(box).display === "contents") box = box.parentElement;
      if (!box.checkVisibility({ opacityProperty: true })) continue;
      textChars += text.length;
      const region = regionOf(parent);
      if (!region) continue;
      if (parent.closest(controls)) continue;
      const heading = parent.closest(headings);
      // A visible pending result takes precedence over adjacent links and images.
      if (loading.test(text)) {
        region.busy = true;
        continue;
      }
      if (promoLabel.test(text)) continue;
      if (heading && !(purpose === "search" && (parent.closest("a[href]") || noMatches.test(text)))) continue;
      if (parent.closest("a[href]")) region.links++;
      region.content += text;
    }
  }
  const elements = body?.querySelectorAll("img[src], picture, svg, canvas, video, audio[controls], iframe, button, input, select, textarea, [role=button]");
  const visibleElements = Array.from(elements ?? []).reduce((count, element) => count + Number(visible(element)), 0);
  for (const img of body?.querySelectorAll("img") ?? []) {
    if (!img.complete || !img.naturalWidth || img.closest(controls + "," + headings) || !visible(img)) continue;
    const region = regionOf(img);
    if (region) region.image = true;
  }
  for (const el of document.querySelectorAll('[aria-busy=true],.spinner,.loading,[role~=progressbar i]')) {
    const region = regionOf(el);
    if (region && visible(el)) region.busy = true;
  }
  // A sponsored child can leave a perfectly visible article with no usable
  // content. Keep real articles (including pending ones) ahead of body siblings.
  const result = mains.length || primary.content || primary.image || primary.busy ? primary : fallback;
  const doctype = document.doctype ? new XMLSerializer().serializeToString(document.doctype) : "";
  return {
    url: location.href,
    navigationUrl: performance.getEntriesByType("navigation")[0]?.name,
    html: doctype + (document.documentElement?.outerHTML ?? ""),
    complete: document.readyState === "complete",
    textChars,
    visibleElements,
    challenge: !!document.querySelector("form#challenge-form, #challenge-stage, [data-webview-challenge]"),
    ...result,
  };
}

function navigationRace(error: unknown) {
  return error instanceof Error &&
    /execution context was destroyed|cannot find context with specified id|net::ERR_ABORTED/i.test(error.message);
}

export class Renderer {
  private browser?: Promise<Browser>;
  private active = 0;
  private readonly verifying = new Set<string>();
  private closing = false;
  private idle?: NodeJS.Timeout;

  private scheduleIdle() {
    clearTimeout(this.idle);
    if (this.active || this.closing || !this.browser) return;
    this.idle = setTimeout(() => {
      if (this.verified.size) return this.scheduleIdle();
      const previous = this.browser;
      this.browser = undefined;
      void previous?.then(browser => browser.close()).catch(() => undefined);
    }, this.idleMs).unref();
  }

  invalidate(scope: SourceScope) {
    return this.verified.invalidate(scope);
  }

  constructor(
    private readonly timeout: number,
    private readonly capacity: number,
    private readonly launch: () => Promise<Browser> = () => chromium.launch({
      chromiumSandbox: true,
      channel: this.edition === "full" ? "chromium" : undefined,
      timeout,
    }),
    readonly verification = new VerificationSessions(),
    private readonly verified = new VerifiedContexts(),
    readonly edition: "lite" | "full" = "full",
    private readonly idleMs = 60_000,
  ) {}

  private getBrowser(): Promise<Browser> {
    this.browser ??= this.launch().then(browser => {
      const current = this.browser;
      browser.once("disconnected", () => { if (this.browser === current) this.browser = undefined; });
      return browser;
    }).catch(() => {
      this.browser = undefined;
      throw new RenderError(503, "browser_unavailable");
    });
    return this.browser;
  }

  async close(): Promise<void> {
    this.closing = true;
    clearTimeout(this.idle);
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
    let interactive = this.edition === "full" && !!options?.interactive;
    const owner = interactive ? options?.scope.user : undefined;
    if (owner && this.verifying.has(owner)) {
      throw new RenderError(409, "verification_already_running");
    }
    clearTimeout(this.idle);
    this.active++;
    const started = performance.now();
    const deadline = started + this.timeout;
    const timeout = AbortSignal.timeout(this.timeout);
    const signal = AbortSignal.any([timeout, clientSignal]);
    let context: BrowserContext | undefined;
    let redirectContext: BrowserContext | undefined;
    let closingRedirect: Promise<void> | undefined;
    let page: Page | undefined;
    let lease: Awaited<ReturnType<VerifiedContexts["borrow"]>>;
    let stage = "browser";
    let observation: { upstream_status?: number; html_bytes?: number; visible_text_chars?: number; visible_elements?: number } = {};
    const failure = (status: number, code: string) => new RenderError(status, code, {
      phase: stage, elapsed_ms: Math.round(performance.now() - started), ...observation,
    });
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
      if (retained && !promoted) await lease?.invalidate();
      await lease?.release();
      if (owner && retained) this.verifying.delete(owner);
      this.active--;
      this.scheduleIdle();
    };
    let isSettledBlank = () => false;
    let blankAtDeadline = false;
    const abortRender = () => {
      blankAtDeadline = stage === "document" && isSettledBlank();
      void closeContext();
    };
    signal.addEventListener("abort", abortRender, { once: true });
    try {
      if (options) {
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
      if (cookies.length) {
        const existing = lease ? await context.cookies(input.url.href) : [];
        const additions = cookies.filter(cookie => !existing.some(saved => saved.name === cookie.name));
        if (additions.length) await context.addCookies(additions);
      }

      stage = "navigation";
      const isolateRedirect = async () => {
        redirectContext = await browser.newContext({ acceptDownloads: false, serviceWorkers: "block" });
        redirectContext.setDefaultTimeout(this.timeout);
        return redirectContext;
      };
      const { response, url } = await navigateResponse(context, input, signal, deadline, isolateRedirect);
      // A redirect may render public content, but it must not transfer the
      // original site's permission to open or retain a prompt.
      if (redirectContext) interactive = false;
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
      if (interactive && !lease) context.on("page", closePopup);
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
      let blankDocument: { revision: number; url: string } | undefined;
      const outstanding = new Set<Request>();
      isSettledBlank = () => blankDocument?.revision === revision &&
        blankDocument.url === target.url() && !outstanding.size;
      target.on("request", request => {
        if (request.isNavigationRequest() || ["xhr", "fetch"].includes(request.resourceType())) outstanding.add(request);
      });
      target.on("requestfinished", request => outstanding.delete(request));
      target.on("requestfailed", request => outstanding.delete(request));
      target.on("response", next => {
        const request = next.request();
        if (request.isNavigationRequest() && request.frame() === target.mainFrame()) {
          status = next.status();
          observation = { upstream_status: status };
          challenged = next.headers()["cf-mitigated"]?.trim().toLowerCase() === "challenge";
          documentUrl = next.url();
          revision++;
        }
      });
      observation = { upstream_status: status };
      try {
        await target.goto(url.href, { waitUntil: "domcontentloaded" });
      } catch (error) {
        if (!navigationRace(error)) throw error;
      }
      const matchesResponse = (candidate: string) => {
        if (candidate === "about:blank") return false;
        const current = httpUrl(candidate);
        const observed = httpUrl(documentUrl);
        current.hash = observed.hash = "";
        return current.href === observed.href;
      };

      if (challenged) {
        const grace = Math.min(1800, Math.max(0, this.timeout - input.wait - 400));
        const until = Date.now() + grace;
        while (challenged && Date.now() < until) await wait(100, undefined, { signal });
      }
      let ranScript = false;
      let stableSince = 0;
      let previous = "";
      let readyAfter = 0;
      const pending = (html = "", url = target.url()): RenderedPage => ({ html, url, status, challenged: true });
      const collect = async (): Promise<RenderedPage | undefined> => {
        if (target.url() === "about:blank") return undefined;
        const current = httpUrl(target.url());
        if (origin && current.origin !== origin) throw failure(502, "verification_origin_changed");
        if (redirects.has(status)) return undefined;
        const generation = revision;
        try {
          stage = "document";
          const snapshot = await target.evaluate(captureDocument, input.purpose);
          if (generation !== revision || target.url() !== snapshot.url ||
              !matchesResponse(snapshot.navigationUrl ?? snapshot.url)) return undefined;
          if (challenged || snapshot.challenge) {
            previous = "";
            readyAfter = performance.now() + input.wait;
            return pending(snapshot.html, snapshot.url);
          }
          if (!ranScript && input.script?.trim()) {
            stage = "script";
            ranScript = true;
            await target.evaluate(input.script);
            readyAfter = performance.now() + input.wait;
            return undefined;
          }
          observation = {
            upstream_status: status,
            html_bytes: Buffer.byteLength(snapshot.html),
            visible_text_chars: snapshot.textChars,
            visible_elements: snapshot.visibleElements,
          };
          const successful = status >= 200 && status < 300;
          if (successful && !snapshot.textChars && !snapshot.visibleElements) {
            previous = "";
            blankDocument = snapshot.complete ? { revision: generation, url: snapshot.url } : undefined;
            return undefined;
          }
          blankDocument = undefined;
          if (successful) {
            const now = performance.now();
            if (now < readyAfter) return undefined;
            // Start the settle clock only after positive content evidence.
            // Neither network idleness nor the fetch grace period supplies it.
            const typed = input.purpose && input.purpose !== "page";
            const image = snapshot.image && input.purpose !== "search" && input.purpose !== "catalog";
            if (snapshot.busy || (typed && !snapshot.content && !image)) {
              previous = "";
              return undefined;
            }
            const signature = JSON.stringify([generation, snapshot.url, snapshot.content, image, snapshot.links]);
            if (signature !== previous) {
              previous = signature;
              stableSince = now;
            }
            const ambiguous = !snapshot.content ||
              (input.purpose === "search" && !snapshot.links) ||
              (input.purpose === "chapter" && snapshot.content.length < 10);
            const settle = ambiguous ? 1300 : (typed || retained ? 450 : 150);
            if (now - stableSince < settle || (outstanding.size && now - stableSince < 2200)) return undefined;
          }
          return { html: snapshot.html, url: snapshot.url, status, challenged: false };
        } catch (error) {
          if (navigationRace(error)) return undefined;
          throw error;
        }
      };

      stage = "script";
      if (!challenged && input.script?.trim() && matchesResponse(target.url()) &&
          !(await target.evaluate(captureDocument, input.purpose)).challenge) {
        ranScript = true;
        try {
          await target.evaluate(input.script);
        } catch (error) {
          if (!navigationRace(error)) throw error;
        }
      }
      stage = "document";
      await wait(input.wait, undefined, { signal });
      let document: RenderedPage | undefined;
      // Use the original request budget and leave a small margin to send the diagnostic.
      const collectionDeadline = deadline - 75;
      while (!document) {
        signal.throwIfAborted();
        document = await collect();
        if (document) break;
        const remaining = collectionDeadline - performance.now();
        if (remaining <= 0) {
          if (isSettledBlank()) {
            throw failure(502, "empty_document");
          }
          throw failure(504, "render_timeout");
        }
        await wait(Math.min(100, remaining), undefined, { signal });
      }
      signal.throwIfAborted();
      if (interactive && document.challenged && options) {
        if (this.verifying.has(options.scope.user)) throw failure(409, "verification_already_running");
        if (this.verifying.size >= Math.max(1, this.capacity - 1)) throw failure(503, "verification_busy");
        this.verifying.add(options.scope.user);
        const scopedContext = context;
        const sessionId = this.verification.keep(target, release, async () => (await collect()) ?? pending(), async () => {
          if (httpUrl(target.url()).origin !== input.url.origin) {
            throw new RenderError(502, "verification_origin_changed");
          }
          if (!lease) scopedContext.off("page", closePopup);
          await this.verified.save(options.scope, input.url.origin, scopedContext);
          promoted = true;
        });
        retained = true;
        return { sessionId, origin: input.url.origin };
      }
      if (!document.challenged) return document;
      if (!redirectContext) await lease?.invalidate();
      return document;
    } catch (error) {
      if (clientSignal.aborted) {
        throw new RenderError(499, "client_cancelled");
      }
      if (timeout.aborted && blankAtDeadline) {
        throw failure(502, "empty_document");
      }
      if (timeout.aborted || error instanceof errors.TimeoutError) {
        throw failure(504, "render_timeout");
      }
      if (error instanceof RenderError) {
        throw error;
      }
      throw failure(502, stage === "script" ? "script_failed" : `${stage}_failed`);
    } finally {
      signal.removeEventListener("abort", abortRender);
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
