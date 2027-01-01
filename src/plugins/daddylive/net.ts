import type { Env } from "../../env";
import { checkHttpUrl } from "../../http";
import { PluginUpstreamError } from "../kit";
import type { PluginFetchInit, PluginFetchResult } from "../types";
import { USER_AGENT } from "./config";
import type { ResolveNetwork } from "./decrypt";
import {
  clearanceFor,
  isCloudflareChallenge,
  isSolverFetchRequired,
  markSolverFetchRequired,
  rememberClearance,
  solvePageRequest,
  solverEndpoint,
  solverFetch,
  SolverError,
  type SolvedPage,
  type SolverFetchResult,
} from "./solver";

export interface FetchCarrier {
  env: Env;
  allowPrivate: boolean;
  fetch(url: string, init?: PluginFetchInit): Promise<PluginFetchResult>;
}

/** Adapt the region-aware plugin fetcher into the resolver's network interface. */
// Resolution only fetches small HTML / JSON / ticket documents; cap the time
// to first byte so dead player hosts cannot stall the fallback cascade.
const RESOLVE_FETCH_TIMEOUT_MS = 8_000;
const SOLVER_PAGE_TIMEOUT_MS = 30_000;
const SOLVER_RETRY_STATUSES = new Set([403, 429, 503]);

function messageOf(error: unknown): string {
  if (error instanceof Error && error.message) return error.message;
  return "request failed";
}

function translateError(error: unknown, url: string): Error {
  if (error instanceof PluginUpstreamError) {
    if (error.status != null) return new Error(`fetch failed (HTTP ${error.status}): ${url}`);
    return error;
  }
  if (error instanceof Error) return error;
  return new Error(`fetch failed: ${url}`);
}

function isSolverRetryable(error: unknown): boolean {
  if (error instanceof PluginUpstreamError) {
    if (error.message.startsWith("URL is not allowed")) return false;
    if (error.status == null) return true;
    return SOLVER_RETRY_STATUSES.has(error.status);
  }
  return true;
}

function applyClearance(url: string, headers: Record<string, string> | undefined): Record<string, string> | undefined {
  const clearance = clearanceFor(url);
  if (!clearance) return headers;
  const out: Record<string, string> = {};
  let hasUserAgent = false;
  let hasCookie = false;
  for (const [key, value] of Object.entries(headers ?? {})) {
    const lower = key.toLowerCase();
    if (lower === "user-agent") {
      hasUserAgent = true;
      out[key] = clearance.userAgent || value;
      continue;
    }
    if (lower === "cookie") {
      hasCookie = true;
      out[key] = value;
      continue;
    }
    out[key] = value;
  }
  if (!hasUserAgent && clearance.userAgent) out["user-agent"] = clearance.userAgent;
  if (!hasCookie && clearance.cookie) out["cookie"] = clearance.cookie;
  return out;
}

type SmartFetchResult =
  | { kind: "direct"; result: PluginFetchResult }
  | { kind: "solved"; result: SolvedPage };

function refererFromHeaders(headers: Record<string, string> | undefined): string | undefined {
  if (!headers) return undefined;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "referer" && typeof value === "string" && value) return value;
  }
  return undefined;
}

function solvedFromFetch(fetched: SolverFetchResult): SolvedPage {
  const page: SolvedPage = {
    url: fetched.url,
    status: fetched.status,
    headers: fetched.headers,
    bytes: fetched.bytes,
    text: "",
    cookies: fetched.cookies,
    userAgent: fetched.userAgent,
  };
  Object.defineProperty(page, "text", {
    enumerable: true,
    get() {
      return new TextDecoder("utf-8").decode(fetched.bytes);
    },
  });
  return page;
}

export function createResolveNetwork(carrier: FetchCarrier): ResolveNetwork {
  async function fetchSmart(
    url: string,
    headers: Record<string, string> | undefined,
    timeoutMs: number,
  ): Promise<SmartFetchResult> {
    const forceSolver = isSolverFetchRequired(url);
    let direct: PluginFetchResult | null = null;
    let directError: unknown = null;
    if (!forceSolver) {
      try {
        direct = await carrier.fetch(url, { headers: applyClearance(url, headers), timeoutMs });
        const body = direct.response.text();
        if (!isCloudflareChallenge(direct.response.status, direct.response.headers, body)) {
          return { kind: "direct", result: direct };
        }
      } catch (error) {
        directError = error;
      }
    }

    if (!solverEndpoint(carrier.env, carrier.allowPrivate)) {
      if (direct) return { kind: "direct", result: direct };
      throw translateError(directError, url);
    }
    if (directError && !isSolverRetryable(directError)) {
      throw translateError(directError, url);
    }

    const solverContext = { env: carrier.env, allowPrivate: carrier.allowPrivate };

    // 1) Raw fetch inside the solver's browser (solver's IP/TLS/UA, no page
    //    navigation side effects). Works for embeds that block Worker IPs.
    try {
      const fetched = await solverFetch(solverContext, {
        pageUrl: url,
        url,
        referer: refererFromHeaders(headers),
        headers: headers ?? {},
        binary: true,
        timeoutMs: SOLVER_PAGE_TIMEOUT_MS,
      });
      if (fetched.status >= 200 && fetched.status < 300) {
        const body = fetched.status === 403 || fetched.status === 429 || fetched.status === 503 ? fetched.text : "";
        if (!isCloudflareChallenge(fetched.status, fetched.headers, body)) {
          markSolverFetchRequired(url);
          return { kind: "solved", result: solvedFromFetch(fetched) };
        }
      }
    } catch {
      /* fall through to top-level navigation solve */
    }

    // 2) Top-level navigation solve (Cloudflare/Turnstile interstitials).
    try {
      const solved = await solvePageRequest(solverContext, {
        url,
        headers,
        timeoutMs: SOLVER_PAGE_TIMEOUT_MS,
        binary: true,
      });
      if (isCloudflareChallenge(solved.status, solved.headers, solved.text)) {
        throw new SolverError(`solver could not clear the Cloudflare challenge (HTTP ${solved.status})`);
      }
      rememberClearance(url, solved.cookies, solved.userAgent);
      markSolverFetchRequired(url);
      return { kind: "solved", result: solved };
    } catch (error) {
      if (directError) {
        const base = translateError(directError, url);
        throw new Error(`${base.message} (solver: ${messageOf(error)})`);
      }
      throw new Error(`Cloudflare challenge could not be solved: ${messageOf(error)}`);
    }
  }

  return {
    async getText(url, headers) {
      const fetched = await fetchSmart(url, headers, RESOLVE_FETCH_TIMEOUT_MS);
      if (fetched.kind === "solved") {
        return { text: fetched.result.text, url: fetched.result.url || url, status: fetched.result.status };
      }
      const result = fetched.result;
      return { text: result.response.text(), url: result.response.url, status: result.response.status };
    },
    async getJson<T = unknown>(url: string, headers?: Record<string, string>, timeoutMs?: number): Promise<T> {
      const fetched = await fetchSmart(url, headers, timeoutMs ?? RESOLVE_FETCH_TIMEOUT_MS);
      const text = fetched.kind === "solved" ? fetched.result.text : fetched.result.response.text();
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new Error(`Invalid JSON response from ${url}`);
      }
    },
    async getBytes(url, headers) {
      const fetched = await fetchSmart(url, headers, RESOLVE_FETCH_TIMEOUT_MS);
      if (fetched.kind === "solved") {
        return { bytes: fetched.result.bytes, status: fetched.result.status };
      }
      return { bytes: fetched.result.response.bytes, status: fetched.result.response.status };
    },
  };
}

/** Direct edge POST (the egress relay only forwards GET/HEAD). */
export async function directPostJson<T>(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  allowPrivate: boolean,
): Promise<T> {
  const check = checkHttpUrl(url, allowPrivate);
  if (!check.ok || !check.url) throw new Error(`URL is not allowed: ${check.error ?? "invalid URL"}`);
  const res = await fetch(check.url.toString(), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "user-agent": USER_AGENT,
      ...headers,
    },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`fetch failed (HTTP ${res.status}): ${url}`);
  return (await res.json()) as T;
}
