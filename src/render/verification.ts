import { randomUUID } from "node:crypto";
import type { Page } from "playwright";
import { httpUrl, RenderError } from "../api/protocol.js";

export interface RenderedPage {
  html: string;
  url: string;
  status: number;
  challenged: boolean;
}

export const viewport = { width: 390, height: 620 };

interface Session {
  page: Page;
  release: () => Promise<void>;
  document: () => Promise<RenderedPage>;
  promote?: () => Promise<void>;
  delivered: boolean;
  expire: () => void;
  idle: NodeJS.Timeout;
  deadline: NodeJS.Timeout;
  busy: boolean;
}

const namedKeys = new Set([
  "Tab", "Shift+Tab", "Enter", "Escape", "Backspace", "Delete", "ArrowDown", "ArrowUp",
  "ArrowLeft", "ArrowRight", "Home", "End", "PageDown", "PageUp",
]);

function coordinate(value: unknown, size: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new RenderError(400, "invalid_input");
  }
  return Math.min(size - 1, Math.floor(value * size));
}

export class VerificationSessions {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly idleMs = 45_000, private readonly totalMs = 180_000) {}

  keep(page: Page, release: Session["release"], document: Session["document"], promote?: Session["promote"]): string {
    const id = randomUUID();
    const expire = () => { void this.close(id); };
    this.sessions.set(id, {
      page, release, document, promote, expire, busy: false, delivered: false,
      idle: setTimeout(expire, this.idleMs).unref(),
      deadline: setTimeout(expire, this.totalMs).unref(),
    });
    page.once("close", expire);
    page.once("crash", expire);
    return id;
  }

  private detach(id: string) {
    const session = this.sessions.get(id);
    if (!session) return;
    this.sessions.delete(id);
    clearTimeout(session.idle);
    clearTimeout(session.deadline);
    session.page.off("close", session.expire);
    session.page.off("crash", session.expire);
    return session;
  }

  async close(id: string): Promise<void> {
    const session = this.detach(id);
    if (!session) return;
    await session.release();
  }

  async closeAll(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map(id => this.close(id)));
  }

  private async use<T>(id: string, activity: boolean, fn: (s: Session) => Promise<T>, accepting = false): Promise<T> {
    const session = this.sessions.get(id);
    if (!session) throw new RenderError(410, "verification_expired");
    if (session.busy) throw new RenderError(409, "verification_busy");
    if (session.delivered !== accepting) throw new RenderError(410, "verification_expired");
    session.busy = true;
    if (activity) session.idle.refresh();
    try {
      return await fn(session);
    } finally {
      session.busy = false;
    }
  }

  frame(id: string) {
    return this.use(id, true, async ({ page }) => {
      const origin = httpUrl(page.url()).origin;
      const bytes = await page.screenshot({ type: "jpeg", quality: 82, timeout: 3000 });
      if (httpUrl(page.url()).origin !== origin) throw new RenderError(409, "verification_busy");
      return { origin, jpeg: bytes.toString("base64") };
    });
  }

  input(id: string, action: Record<string, unknown>) {
    return this.use(id, true, async ({ page }) => {
      // Bind input to the origin displayed with the last frame.
      if (httpUrl(page.url()).origin !== action.origin) throw new RenderError(409, "verification_busy");
      switch (action.kind) {
        case "tap":
          await page.touchscreen.tap(coordinate(action.x, viewport.width), coordinate(action.y, viewport.height));
          return;
        case "click":
          await page.mouse.click(coordinate(action.x, viewport.width), coordinate(action.y, viewport.height));
          return;
        case "scroll": {
          const dx = action.dx ?? 0;
          const dy = action.dy ?? 0;
          if (typeof dx !== "number" || typeof dy !== "number" ||
            !Number.isFinite(dx) || !Number.isFinite(dy) || Math.abs(dx) > 1500 || Math.abs(dy) > 1500) {
            throw new RenderError(400, "invalid_input");
          }
          await page.mouse.move(coordinate(action.x, viewport.width), coordinate(action.y, viewport.height));
          await page.mouse.wheel(dx, dy);
          return;
        }
        case "key":
          if (typeof action.key !== "string" || !namedKeys.has(action.key)) break;
          await page.keyboard.press(action.key);
          return;
        case "text":
          if (typeof action.text !== "string" || action.text.length > 120 || /[\x00-\x1f\x7f]/.test(action.text)) break;
          await page.keyboard.insertText(action.text);
          return;
      }
      throw new RenderError(400, "invalid_input");
    });
  }

  result(id: string) {
    return this.use(id, false, async session => {
      const document = await session.document();
      if (document.challenged) return null;
      if (session.promote && document.status >= 200 && document.status < 300) {
        session.delivered = true;
      } else {
        await this.close(id);
      }
      return document;
    });
  }

  accept(id: string) {
    return this.use(id, false, async session => {
      this.detach(id);
      try {
        await session.promote?.();
      } finally {
        await session.release();
      }
    }, true);
  }
}
