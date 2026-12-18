import type { BrowserContext } from "playwright";
import { RenderError } from "../api/protocol.js";

export interface SourceScope {
  user: string;
  source: string;
  revision: string;
}

interface VerifiedContext {
  scope: SourceScope;
  origin: string;
  context: BrowserContext;
  deadline: NodeJS.Timeout;
  inUse: number;
}

export class VerifiedContexts {
  private readonly entries = new Map<string, VerifiedContext>();
  private stopped = false;

  constructor(private readonly limit = 8, private readonly lifetime = 15 * 60_000) {}

  get size() { return this.entries.size; }

  private key(scope: SourceScope) {
    return `${scope.user}/${scope.source}`;
  }

  private async remove(key: string, entry: VerifiedContext) {
    if (this.entries.get(key) !== entry) return;
    this.entries.delete(key);
    clearTimeout(entry.deadline);
    if (!entry.inUse) await entry.context.close().catch(() => undefined);
  }

  async save(scope: SourceScope, origin: string, context: BrowserContext) {
    if (this.stopped) throw new RenderError(503, "renderer_unavailable");
    const key = this.key(scope);
    const previous = this.entries.get(key);
    if (previous?.context === context) {
      previous.deadline.refresh();
      return;
    }
    const replaced = previous ? this.remove(key, previous) : undefined;
    let evicted;
    if (this.entries.size >= this.limit) {
      const oldest = [...this.entries].find(([, entry]) => !entry.inUse);
      if (!oldest) throw new RenderError(503, "verified_contexts_busy");
      evicted = this.remove(...oldest);
    }
    const entry: VerifiedContext = {
      scope, origin, context, inUse: 0,
      deadline: setTimeout(() => { void this.remove(key, entry); }, this.lifetime).unref(),
    };
    this.entries.set(key, entry);
    context.once("close", () => {
      if (this.entries.get(key) === entry) this.entries.delete(key);
      clearTimeout(entry.deadline);
    });
    await Promise.all([replaced, evicted]);
  }

  async borrow(scope: SourceScope, origin: string) {
    const key = this.key(scope);
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (entry.scope.revision !== scope.revision) {
      await this.remove(key, entry);
      return undefined;
    }
    if (entry.origin !== origin) return undefined;
    entry.inUse++;
    return {
      context: entry.context,
      release: async () => {
        if (--entry.inUse === 0 && this.entries.get(key) !== entry) {
          await entry.context.close().catch(() => undefined);
        }
      },
      invalidate: () => this.remove(key, entry),
    };
  }

  async invalidate(scope: SourceScope) {
    const key = this.key(scope);
    const entry = this.entries.get(key);
    if (entry && entry.scope.revision === scope.revision) await this.remove(key, entry);
  }

  async has(scope: SourceScope): Promise<boolean> {
    const key = this.key(scope);
    const entry = this.entries.get(key);
    if (!entry) return false;
    if (entry.scope.revision === scope.revision) return true;
    await this.remove(key, entry);
    return false;
  }

  async close() {
    this.stopped = true;
    await Promise.all([...this.entries].map(([key, entry]) => this.remove(key, entry)));
  }
}
