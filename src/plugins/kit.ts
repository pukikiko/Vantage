import {
  attemptFromResult,
  fetchViaRegion,
  formatAttempts,
  type EgressAttempt,
  type EgressResult,
} from "../egress";
import type { Env } from "../env";
import { CORS_HEADERS, applyCors, checkHttpUrl } from "../http";
import type { RegionId } from "../regions";
import type { PluginFetchInit, PluginFetchResult } from "./types";

/** Thrown when a plugin fetch fails in every region or targets a disallowed URL. */
export class PluginUpstreamError extends Error {
  attempts: EgressAttempt[];
  status: number | null;

  constructor(message: string, attempts: EgressAttempt[] = [], status: number | null = null) {
    super(message);
    this.name = "PluginUpstreamError";
    this.attempts = attempts;
    this.status = status;
  }
}

export interface PluginResponseInit {
  status?: number;
  contentType?: string | null;
  region?: RegionId | null;
  colo?: string | null;
  kind?: string | null;
  durationMs?: number | null;
  cacheControl?: string;
  extraHeaders?: Record<string, string>;
}

/**
 * Shared response headers for plugin-relayed stream responses. Mirrors the
 * headers the core relay emits (CORS, proxy region, egress colo, stream kind).
 */
export function pluginProxyHeaders(init: PluginResponseInit = {}): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
  if (init.contentType) headers.set("content-type", init.contentType);
  headers.set("cache-control", init.cacheControl ?? "no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-robots-tag", "noindex, nofollow");
  headers.set("referrer-policy", "no-referrer");
  if (init.region) headers.set("x-proxy-region", init.region);
  if (init.colo) headers.set("x-egress-cola", init.colo);
  if (init.kind) headers.set("x-stream-kind", init.kind);
  if (init.durationMs != null && Number.isFinite(init.durationMs)) {
    headers.set("x-proxy-duration-ms", String(Math.max(0, Math.round(init.durationMs))));
  }
  if (init.extraHeaders) {
    for (const [key, value] of Object.entries(init.extraHeaders)) headers.set(key, value);
  }
  return headers;
}

/** Plain-text error response with CORS headers, suitable for player-facing routes. */
export function pluginTextResponse(message: string, status: number, headers: Record<string, string> = {}): Response {
  const out = new Headers({
    "content-type": "text/plain; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-robots-tag": "noindex, nofollow",
  });
  for (const [key, value] of Object.entries(CORS_HEADERS)) out.set(key, value);
  for (const [key, value] of Object.entries(headers)) out.set(key, value);
  return new Response(message, { status, headers: out });
}

/** Marker helper for callers that want to attach CORS to an existing Headers object. */
export function withPluginCors(headers: Headers): Headers {
  return applyCors(headers);
}

/**
 * Fetch a URL through the region chain, buffering the body. Regions are tried
 * in order until one returns a 2xx response (204 counts as a failure).
 * Non-2xx responses are treated as failures and the next region is tried.
 * When every region fails, the thrown error carries the last status and the
 * per-region attempts for diagnostics.
 */
export async function fetchBuffered(
  env: Env,
  regions: RegionId[],
  url: string,
  init: PluginFetchInit = {},
  allowPrivate = false,
): Promise<PluginFetchResult> {
  const check = checkHttpUrl(url, allowPrivate);
  if (!check.ok || !check.url) {
    throw new PluginUpstreamError(`URL is not allowed: ${check.error ?? "invalid URL"}`);
  }
  const method = init.method === "HEAD" ? "HEAD" : "GET";
  const attempts: EgressAttempt[] = [];
  let lastStatus: number | null = null;
  let lastError = "Upstream request failed";

  for (const region of regions) {
    let result: EgressResult | null = null;
    try {
      result = await fetchViaRegion(env, region, {
        url: check.url.toString(),
        method,
        headers: init.headers,
        timeoutMs: init.timeoutMs,
      });
      const status = result.meta.status;
      if (status >= 200 && status < 300 && status !== 204) {
        const bytes = new Uint8Array(await result.response.arrayBuffer());
        attempts.push(attemptFromResult(result, true));
        const responseHeaders = result.response.headers;
        return {
          response: {
            status,
            url: result.meta.upstreamUrl || check.url.toString(),
            headers: responseHeaders,
            bytes,
            text() {
              return new TextDecoder("utf-8").decode(bytes);
            },
          },
          region,
          colo: result.meta.colo,
          durationMs: result.meta.durationMs,
          attempts,
        };
      }
      const reason = status === 204 ? "Empty response (HTTP 204)" : `HTTP ${status}`;
      attempts.push(attemptFromResult(result, false, reason));
      lastStatus = status;
      lastError = reason;
      await result.response.body?.cancel().catch(() => undefined);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Upstream request failed";
      lastError = message;
      if (result) {
        attempts.push(attemptFromResult(result, false, message));
        await result.response.body?.cancel().catch(() => undefined);
      } else {
        attempts.push({ region, ok: false, error: message });
      }
    }
  }

  const summary = attempts.length ? formatAttempts(attempts) : lastError;
  throw new PluginUpstreamError(`Upstream request failed — ${summary}`, attempts, lastStatus);
}
