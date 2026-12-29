import { checkHttpUrl } from "../../http";
import { PluginUpstreamError } from "../kit";
import type { PluginFetchInit, PluginFetchResult } from "../types";
import { USER_AGENT } from "./config";
import type { ResolveNetwork } from "./decrypt";

export interface FetchCarrier {
  allowPrivate: boolean;
  fetch(url: string, init?: PluginFetchInit): Promise<PluginFetchResult>;
}

/** Adapt the region-aware plugin fetcher into the resolver's network interface. */
// Resolution only fetches small HTML / JSON / ticket documents; cap the time
// to first byte so dead player hosts cannot stall the fallback cascade.
const RESOLVE_FETCH_TIMEOUT_MS = 8_000;

export function createResolveNetwork(carrier: FetchCarrier): ResolveNetwork {
  async function get(
    url: string,
    headers?: Record<string, string>,
    timeoutMs = RESOLVE_FETCH_TIMEOUT_MS,
  ): Promise<PluginFetchResult> {
    try {
      return await carrier.fetch(url, { headers, timeoutMs });
    } catch (error) {
      if (error instanceof PluginUpstreamError && error.status != null) {
        throw new Error(`fetch failed (HTTP ${error.status}): ${url}`);
      }
      throw error;
    }
  }

  return {
    async getText(url, headers) {
      const result = await get(url, headers);
      return { text: result.response.text(), url: result.response.url, status: result.response.status };
    },
    async getJson<T = unknown>(url: string, headers?: Record<string, string>, timeoutMs?: number): Promise<T> {
      const result = await get(url, headers, timeoutMs);
      return JSON.parse(result.response.text()) as T;
    },
    async getBytes(url, headers) {
      const result = await get(url, headers);
      return { bytes: result.response.bytes, status: result.response.status };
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
