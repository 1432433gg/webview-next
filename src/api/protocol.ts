import { validateHeaderName, validateHeaderValue, type IncomingMessage } from "node:http";

interface RenderDiagnostics {
  phase: string;
  elapsed_ms: number;
  upstream_status?: number;
  html_bytes?: number;
  visible_text_chars?: number;
  visible_elements?: number;
}

export class RenderError extends Error {
  constructor(readonly status: number, readonly code: string, readonly diagnostics?: RenderDiagnostics) {
    super(code);
  }
}

export interface RenderRequest {
  url: URL;
  headers: Record<string, string>;
  method: "GET" | "POST";
  body?: string;
  singleSubmission: boolean;
  script?: string;
  wait: number;
  purpose?: "search" | "chapter" | "catalog" | "detail" | "page";
}

const bodyLimit = 1024 * 1024;
const excludedHeaders = new Set([
  "accept-encoding", "connection", "content-length", "expect", "host", "keep-alive",
  "proxy-authenticate", "proxy-authorization", "te", "trailer", "transfer-encoding", "upgrade",
]);

export function httpUrl(value: unknown, base?: URL): URL {
  if (typeof value !== "string" || !value.trim()) {
    throw new RenderError(400, "invalid_url");
  }
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    throw new RenderError(400, "invalid_url");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new RenderError(400, "invalid_url");
  }
  return url;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export async function readJson(req: IncomingMessage, limit = bodyLimit): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > limit) {
      req.resume();
      throw new RenderError(413, "request_too_large");
    }
    chunks.push(chunk);
  }
  let data: unknown;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new RenderError(400, "invalid_json");
  }
  if (!isRecord(data)) {
    throw new RenderError(400, "invalid_request");
  }
  return data;
}

export async function readRenderRequest(req: IncomingMessage, timeout: number): Promise<RenderRequest> {
  const data = await readJson(req);
  const url = httpUrl(data.url);
  const method = data.http_method ?? "GET";
  const singleSubmission = data.single_submission;
  if (singleSubmission !== undefined && (typeof singleSubmission !== "boolean" || method !== "POST")) {
    throw new RenderError(400, "invalid_request");
  }
  const body = data.body ?? undefined;
  const script = data.js_source ?? undefined;
  const wait = data.wait_ms ?? 0;
  const purpose = data.purpose ?? "page";
  if (purpose !== "search" && purpose !== "chapter" && purpose !== "catalog" &&
      purpose !== "detail" && purpose !== "page") throw new RenderError(400, "invalid_request");
  if ((method !== "GET" && method !== "POST") ||
      (body !== undefined && (method !== "POST" || typeof body !== "string")) ||
      (script !== undefined && typeof script !== "string") ||
      typeof wait !== "number" || !Number.isSafeInteger(wait) || wait < 0 || wait >= timeout) {
    throw new RenderError(400, "invalid_request");
  }
  const headers: Record<string, string> = Object.create(null);
  if (data.headers != null) {
    if (!isRecord(data.headers)) {
      throw new RenderError(400, "invalid_headers");
    }
    for (const [name, value] of Object.entries(data.headers)) {
      if (typeof value !== "string") {
        throw new RenderError(400, "invalid_headers");
      }
      try {
        validateHeaderName(name);
        validateHeaderValue(name, value);
      } catch {
        throw new RenderError(400, "invalid_headers");
      }
      const key = name.toLowerCase();
      if (!excludedHeaders.has(key)) {
        headers[key] = value;
      }
    }
  }
  return { url, headers, method, body, singleSubmission: singleSubmission === true, script, wait, purpose };
}
