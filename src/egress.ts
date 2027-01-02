import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import { MAX_POOL_NODES, UPSTREAM_CONNECT_TIMEOUT_MS } from "./env";
import { getRegion, REGION_HINTS, type RegionId, type RegionHint } from "./regions";

// ---------------------------------------------------------------------------
// Shared types
// ---------------------------------------------------------------------------

export type EgressMethod = "GET" | "HEAD";

export interface EgressRequest {
  url: string;
  method?: EgressMethod;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /**
   * Optional total body deadline for bounded transfers (HLS segments, maps,
   * keys, manifests). When set, the response body is streamed straight through
   * without per-chunk JavaScript wrappers; aborting the fetch signal at the
   * deadline cancels a stalled body natively. This keeps media relay CPU near
   * zero so Workers never trip the per-request CPU limit mid-stream.
   */
  bodyTimeoutMs?: number;
}

export interface EgressAttempt {
  region: RegionId;
  ok: boolean;
  status?: number;
  error?: string;
  durationMs?: number;
}

export interface EgressMeta {
  region: RegionId;
  upstreamUrl: string;
  colo: string;
  durationMs: number;
  status: number;
  error?: string;
  node?: string;
  attempts: EgressAttempt[];
}

export interface EgressResult {
  response: Response;
  meta: EgressMeta;
}

const META_UPSTREAM_URL = "x-iptv-meta-upstream-url";
const META_COLO = "x-iptv-meta-colo";
const META_DURATION = "x-iptv-meta-duration-ms";
const META_ERROR = "x-iptv-meta-error";

const ALLOWED_UPSTREAM_HEADERS = new Set([
  "user-agent",
  "referer",
  "origin",
  "accept",
  "accept-encoding",
  "accept-language",
  "range",
  "if-range",
  "cache-control",
  "pragma",
  // Only plugins attach solver clearance cookies explicitly; core relays never do.
  "cookie",
]);

function sanitizeHeaders(input: Record<string, string> | undefined): Headers {
  const headers = new Headers();
  if (!input) return headers;
  for (const [key, value] of Object.entries(input)) {
    const lower = key.toLowerCase();
    if (!ALLOWED_UPSTREAM_HEADERS.has(lower)) continue;
    if (typeof value !== "string" || /[\r\n]/.test(value)) continue;
    headers.set(lower, value);
  }
  return headers;
}

function encodeHeaderValue(value: string): string {
  return encodeURIComponent(value.slice(0, 400));
}

function coloFromRay(cfRay: string | null): string {
  if (!cfRay) return "";
  const match = /-([A-Za-z]{3})$/.exec(cfRay.trim());
  return match?.[1] ? match[1]!.toUpperCase() : "";
}

function describeError(error: unknown, timeoutMs: number): string {
  if (error instanceof Error) {
    if (error.name === "AbortError" || error.name === "TimeoutError") {
      return `Upstream connection timed out after ${Math.round(timeoutMs / 1000)}s`;
    }
    const message = error.message || error.name;
    return message.length > 240 ? `${message.slice(0, 237)}...` : message;
  }
  return "Upstream request failed";
}

export class EgressTransportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EgressTransportError";
  }
}

/**
 * Abort a streaming response body when the upstream stops sending data for
 * `timeoutMs`. The connect timeout is cleared once headers arrive, so without
 * this a half-open upstream connection would pin the relay and the player in a
 * buffering state indefinitely. Retry/failover logic upstream then gets a
 * concrete error it can react to.
 */
function withBodyIdleTimeout(
  body: ReadableStream<Uint8Array> | null,
  timeoutMs: number,
): ReadableStream<Uint8Array> | null {
  if (!body) return null;
  const reader = body.getReader();
  let finished = false;
  let timedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (finished) return;
      while (true) {
        // The timer only runs while a read is actually outstanding. Backpressure
        // from a slow viewer pauses pulls and must not count as an upstream stall.
        clearTimer();
        timer = setTimeout(() => {
          timedOut = true;
          void reader.cancel("upstream stalled").catch(() => undefined);
        }, timeoutMs);
        let step: ReadableStreamReadResult<Uint8Array>;
        try {
          step = await reader.read();
        } catch (error) {
          clearTimer();
          if (finished) return;
          finished = true;
          controller.error(error);
          return;
        }
        clearTimer();
        if (finished) return;
        if (timedOut) {
          finished = true;
          controller.error(new Error(`Upstream sent no data for ${Math.round(timeoutMs / 1000)}s`));
          return;
        }
        if (step.done) {
          finished = true;
          controller.close();
          return;
        }
        if (step.value && step.value.byteLength > 0) {
          controller.enqueue(step.value);
          return;
        }
      }
    },
    cancel(reason) {
      finished = true;
      clearTimer();
      return reader.cancel(reason).catch(() => undefined);
    },
  });
}

function bodyDeadlineFor(payload: EgressRequest): number {
  const value = Number(payload.bodyTimeoutMs) || 0;
  if (value <= 0) return 0;
  return Math.min(Math.max(value, 1_000), 120_000);
}

export class UpstreamFailure extends Error {
  attempts: EgressAttempt[];

  constructor(attempts: EgressAttempt[]) {
    super(`Upstream request failed — ${formatAttempts(attempts)}`);
    this.name = "UpstreamFailure";
    this.attempts = attempts;
  }
}

export function formatAttempts(attempts: EgressAttempt[]): string {
  if (attempts.length === 0) return "no regions attempted";
  return attempts
    .map(
      (attempt) =>
        `${getRegion(attempt.region).code}: ${attempt.error ?? (attempt.status ? `HTTP ${attempt.status}` : "failed")}`,
    )
    .join("; ");
}

export function isOkStatus(status: number): boolean {
  return status >= 200 && status < 300;
}

export function attemptFromResult(result: EgressResult, ok: boolean, error?: string): EgressAttempt {
  return {
    region: result.meta.region,
    ok,
    status: result.meta.status,
    durationMs: result.meta.durationMs,
    ...(error ? { error } : {}),
  };
}

// ---------------------------------------------------------------------------
// Durable Object: a pinned regional relay
// ---------------------------------------------------------------------------

export class Egress extends DurableObject<Env> {
  override async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") {
      return new Response("Method not allowed", { status: 405 });
    }

    let payload: EgressRequest;
    try {
      payload = (await request.json()) as EgressRequest;
    } catch {
      return new Response("Bad request", { status: 400 });
    }

    let target: URL;
    try {
      target = new URL(payload.url);
    } catch {
      return new Response("Bad upstream URL", { status: 400 });
    }
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      return new Response("Unsupported upstream protocol", { status: 400 });
    }

    const method: EgressMethod = payload.method === "HEAD" ? "HEAD" : "GET";
    const timeoutMs = Math.min(Math.max(Number(payload.timeoutMs) || UPSTREAM_CONNECT_TIMEOUT_MS, 1_000), 60_000);
    const bodyTimeoutMs = bodyDeadlineFor(payload);
    const headers = sanitizeHeaders(payload.headers);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => controller.abort(), timeoutMs);
    const startedAt = Date.now();

    try {
      // `fetch()` runs inside this Durable Object, so the subrequest leaves from
      // the data center where the object was placed via its locationHint.
      const upstream = await fetch(target.toString(), {
        method,
        headers,
        redirect: "follow",
        signal: controller.signal,
      });
      // Once response headers arrive, stop the connect timer. Streaming bodies
      // (live TV, long VOD) must not be cut off by it unless the caller asked
      // for a bounded transfer deadline.
      clearTimeout(timer);

      const responseHeaders = new Headers(upstream.headers);
      responseHeaders.delete("set-cookie");
      responseHeaders.delete("set-cookie2");
      const upstreamUrl = upstream.url || target.toString();
      responseHeaders.set(META_UPSTREAM_URL, upstreamUrl);
      responseHeaders.set(META_DURATION, String(Date.now() - startedAt));
      const colo = coloFromRay(upstream.headers.get("cf-ray"));
      if (colo) responseHeaders.set(META_COLO, colo);

      if (bodyTimeoutMs > 0) {
        // Bounded transfer: abort natively when the deadline expires and pass
        // the body through untouched. No per-chunk JS wrappers, no CPU burn.
        const remaining = bodyTimeoutMs - (Date.now() - startedAt);
        if (remaining > 0) timer = setTimeout(() => controller.abort(), remaining);
        else controller.abort();
        return new Response(upstream.body, {
          status: upstream.status,
          statusText: upstream.statusText,
          headers: responseHeaders,
        });
      }

      // Long-lived streams keep the idle guard so a half-open upstream can't
      // pin the relay forever.
      const idleTimeoutMs = Math.min(Math.max(timeoutMs, 8_000), 30_000);
      const body = withBodyIdleTimeout(upstream.body, idleTimeoutMs);

      return new Response(body, {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: responseHeaders,
      });
    } catch (error) {
      clearTimeout(timer);
      const message = describeError(error, timeoutMs);
      return new Response(null, {
        status: 502,
        headers: {
          [META_ERROR]: encodeHeaderValue(message),
          [META_DURATION]: String(Date.now() - startedAt),
        },
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Worker-side fetch helpers
// ---------------------------------------------------------------------------

const FIXED_NODE_PREFIX = "vantage-egress:v1:";
const POOL_NODE_PREFIX = "vantage-egress:pool:";
const DEFAULT_PROBE_URL = "https://www.cloudflare.com/cdn-cgi/trace";

async function fetchDirect(region: RegionId, init: EgressRequest): Promise<EgressResult> {
  const target = new URL(init.url);
  const method: EgressMethod = init.method === "HEAD" ? "HEAD" : "GET";
  const timeoutMs = Math.min(Math.max(Number(init.timeoutMs) || UPSTREAM_CONNECT_TIMEOUT_MS, 1_000), 60_000);
  const bodyTimeoutMs = bodyDeadlineFor(init);
  const headers = sanitizeHeaders(init.headers);
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();

  let upstream: Response;
  try {
    upstream = await fetch(target.toString(), {
      method,
      headers,
      redirect: "follow",
      signal: controller.signal,
    });
    clearTimeout(timer);
  } catch (error) {
    clearTimeout(timer);
    throw new EgressTransportError(describeError(error, timeoutMs));
  }

  const responseHeaders = new Headers(upstream.headers);
  responseHeaders.delete("set-cookie");
  responseHeaders.delete("set-cookie2");
  const colo = coloFromRay(upstream.headers.get("cf-ray"));
  let body: ReadableStream<Uint8Array> | null;
  if (bodyTimeoutMs > 0) {
    const remaining = bodyTimeoutMs - (Date.now() - startedAt);
    if (remaining > 0) timer = setTimeout(() => controller.abort(), remaining);
    else controller.abort();
    body = upstream.body;
  } else {
    const idleTimeoutMs = Math.min(Math.max(timeoutMs, 8_000), 30_000);
    body = withBodyIdleTimeout(upstream.body, idleTimeoutMs);
  }
  return {
    response: new Response(body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders,
    }),
    meta: {
      region,
      upstreamUrl: upstream.url || target.toString(),
      colo,
      durationMs: Date.now() - startedAt,
      status: upstream.status,
      node: "edge",
      attempts: [],
    },
  };
}

/** Send one request through a specific Durable Object relay node. */
async function fetchViaNode(
  env: Env,
  nodeName: string,
  hint: RegionHint,
  region: RegionId,
  init: EgressRequest,
  knownColo?: string | null,
): Promise<EgressResult> {
  // The hint is honored when the object is first created; later calls route to
  // the same pinned object regardless of where they enter Cloudflare's network.
  const id = env.EGRESS.idFromName(nodeName);
  const stub = env.EGRESS.get(id, { locationHint: hint });

  let response: Response;
  try {
    response = await stub.fetch("https://egress.internal/fetch", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        url: init.url,
        method: init.method ?? "GET",
        headers: init.headers ?? {},
        timeoutMs: init.timeoutMs ?? UPSTREAM_CONNECT_TIMEOUT_MS,
        ...(init.bodyTimeoutMs ? { bodyTimeoutMs: init.bodyTimeoutMs } : {}),
      } satisfies EgressRequest),
    });
  } catch (error) {
    throw new EgressTransportError(describeError(error, UPSTREAM_CONNECT_TIMEOUT_MS));
  }

  if (response.headers.get(META_ERROR)) {
    const message = decodeURIComponent(response.headers.get(META_ERROR) ?? "Upstream request failed");
    await response.body?.cancel().catch(() => undefined);
    throw new EgressTransportError(message);
  }

  const headers = new Headers(response.headers);
  const upstreamUrl = headers.get(META_UPSTREAM_URL) || init.url;
  const colo = headers.get(META_COLO) || knownColo || "";
  const durationMs = Number(headers.get(META_DURATION)) || 0;
  headers.delete(META_UPSTREAM_URL);
  headers.delete(META_COLO);
  headers.delete(META_DURATION);
  headers.delete(META_ERROR);

  return {
    response: new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    }),
    meta: {
      region,
      upstreamUrl,
      colo,
      durationMs,
      status: response.status,
      node: nodeName,
      attempts: [],
    },
  };
}

// ---------------------------------------------------------------------------
// Country-targeted pool (jp / kr)
// ---------------------------------------------------------------------------

interface PoolNode {
  name: string;
  colo: string;
  country: string;
}

interface PoolCacheEntry extends PoolNode {
  expiresAt: number;
}

const poolCache = new WeakMap<D1Database, Map<string, PoolCacheEntry>>();
const poolCandidatesCache = new WeakMap<D1Database, Map<string, { nodes: PoolNode[]; expiresAt: number }>>();
const POOL_CACHE_TTL_MS = 60_000;

function cachePoolNode(db: D1Database, region: RegionId, node: PoolNode): void {
  let map = poolCache.get(db);
  if (!map) {
    map = new Map();
    poolCache.set(db, map);
  }
  map.set(region, { ...node, expiresAt: Date.now() + POOL_CACHE_TTL_MS });
}

function getCachedPoolNode(db: D1Database, region: RegionId): PoolNode | null {
  const entry = poolCache.get(db)?.get(region);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    poolCache.get(db)?.delete(region);
    return null;
  }
  return { name: entry.name, colo: entry.colo, country: entry.country };
}

function parseTrace(text: string): { colo: string; country: string } {
  const values: Record<string, string> = {};
  for (const line of text.split(/\r?\n/)) {
    const index = line.indexOf("=");
    if (index <= 0) continue;
    values[line.slice(0, index).trim()] = line.slice(index + 1).trim();
  }
  return {
    colo: (values.colo ?? "").toUpperCase(),
    country: (values.loc ?? "").toUpperCase(),
  };
}

function buildTraceUrl(env: Env, region: RegionId, nodeName: string): string {
  const traceUrl = new URL(env.PROBE_URL || DEFAULT_PROBE_URL);
  traceUrl.searchParams.set("_vantage_probe", `${Date.now()}`);
  traceUrl.searchParams.set("_vantage_target", region);
  traceUrl.searchParams.set("_vantage_node", nodeName);
  return traceUrl.toString();
}

const TRACE_HEADERS: Record<string, string> = {
  "user-agent": "vantage-iptv-proxy/1.0 (egress-probe)",
  accept: "text/plain",
  "accept-encoding": "identity",
};

async function probeViaNode(
  env: Env,
  nodeName: string,
  hint: RegionHint,
  region: RegionId,
): Promise<{ colo: string; country: string; latencyMs: number; node: string }> {
  const result = await fetchViaNode(
    env,
    nodeName,
    hint,
    region,
    { url: buildTraceUrl(env, region, nodeName), method: "GET", timeoutMs: 12_000, headers: TRACE_HEADERS },
    null,
  );
  if (!isOkStatus(result.meta.status)) {
    await result.response.body?.cancel().catch(() => undefined);
    throw new EgressTransportError(`Probe endpoint returned HTTP ${result.meta.status}`);
  }
  const text = await result.response.text();
  const { colo, country } = parseTrace(text);
  if (!colo) throw new EgressTransportError("Probe endpoint did not report a Cloudflare colo");
  return { colo, country, latencyMs: result.meta.durationMs, node: nodeName };
}

async function listPoolNodesInDb(
  env: Env,
  hint: RegionHint,
  targetCountry: string,
  targetColos: string[],
): Promise<PoolNode[]> {
  const placeholders = targetColos.map(() => "?").join(", ");
  const result = await env.DB.prepare(
    `SELECT name, colo FROM egress_nodes
     WHERE hint = ? AND status = 'ready' AND colo IN (${placeholders})
     ORDER BY latency_ms ASC, shard ASC
     LIMIT 16`,
  )
    .bind(hint, ...targetColos)
    .all<{ name: string; colo: string }>();
  return (result.results ?? []).map((row) => ({ name: row.name, colo: row.colo, country: targetCountry }));
}

async function findPoolNodeInDb(
  env: Env,
  hint: RegionHint,
  targetCountry: string,
  targetColos: string[],
): Promise<PoolNode | null> {
  const nodes = await listPoolNodesInDb(env, hint, targetCountry, targetColos);
  return nodes[0] ?? null;
}

/**
 * Find a relay node verified in the country targeted by `region` ("jp"/"kr").
 *
 * apac-ne objects can spawn in KIX/NRT (Japan) or ICN (South Korea). We create
 * pool shards one at a time, read the real colo from a trace request made
 * inside each object, and reuse the first node whose colo is in the target
 * country's accepted list. Verified nodes stay pinned, so later requests are a
 * cached lookup.
 */
export async function resolvePoolNode(env: Env, region: RegionId): Promise<PoolNode> {
  const info = getRegion(region);
  const targetColos = info.targetColos;
  if (!info.hint || !info.targetCountry || !targetColos?.length) {
    throw new EgressTransportError(`${info.code} is not a country-targeted region`);
  }
  const hint = info.hint;
  const targetCountry = info.targetCountry;

  const cached = getCachedPoolNode(env.DB, region);
  if (cached) return cached;

  const existing = await findPoolNodeInDb(env, hint, targetCountry, targetColos);
  if (existing) {
    cachePoolNode(env.DB, region, existing);
    return existing;
  }

  for (let attempt = 0; attempt < MAX_POOL_NODES; attempt++) {
    const stats = await env.DB.prepare(
      "SELECT COALESCE(MAX(shard), -1) AS max_shard, COUNT(*) AS total FROM egress_nodes WHERE hint = ?",
    )
      .bind(hint)
      .first<{ max_shard: number; total: number }>();
    const total = Number(stats?.total ?? 0);
    if (total >= MAX_POOL_NODES) break;

    const shard = Number(stats?.max_shard ?? -1) + 1;
    const name = `${POOL_NODE_PREFIX}${hint}:${shard}`;
    const claimed = await env.DB.prepare(
      "INSERT OR IGNORE INTO egress_nodes (name, hint, shard, status, created_at) VALUES (?, ?, ?, 'probing', ?)",
    )
      .bind(name, hint, shard, new Date().toISOString())
      .run();
    if (!claimed.meta.changes) continue; // Another request claimed this shard first.

    try {
      const probe = await probeViaNode(env, name, hint, region);
      const matched = targetColos.includes(probe.colo);
      await env.DB.prepare(
        `UPDATE egress_nodes
         SET colo = ?, country = ?, latency_ms = ?, status = 'ready', last_probed_at = ?
         WHERE name = ?`,
      )
        .bind(probe.colo, matched ? targetCountry : probe.country, probe.latencyMs, new Date().toISOString(), name)
        .run();

      if (matched) {
        const node: PoolNode = { name, colo: probe.colo, country: targetCountry };
        cachePoolNode(env.DB, region, node);
        return node;
      }
    } catch (error) {
      // Leave the node out of the pool and try the next shard.
      await env.DB.prepare("UPDATE egress_nodes SET status = 'error', last_probed_at = ? WHERE name = ?")
        .bind(new Date().toISOString(), name)
        .run()
        .catch(() => undefined);
      console.warn(`Relay pool probe failed for ${name}:`, error instanceof Error ? error.message : error);
    }
  }

  const raced = await findPoolNodeInDb(env, hint, targetCountry, targetColos);
  if (raced) {
    cachePoolNode(env.DB, region, raced);
    return raced;
  }

  throw new EgressTransportError(
    `Could not place a relay in ${info.name}. None of the ${MAX_POOL_NODES} apac-ne pool nodes landed in ${targetColos.join("/")}. Try again later or choose another region.`,
  );
}

/**
 * Ordered relay nodes verified in the target country: the cached/preferred
 * node first, then the rest of the pool for failover when a single Durable
 * Object can't reach the upstream.
 */
export async function resolvePoolCandidates(env: Env, region: RegionId): Promise<PoolNode[]> {
  const info = getRegion(region);
  const targetColos = info.targetColos;
  if (!info.hint || !info.targetCountry || !targetColos?.length) {
    throw new EgressTransportError(`${info.code} is not a country-targeted region`);
  }
  const memory = poolCandidatesCache.get(env.DB)?.get(region);
  if (memory && memory.expiresAt > Date.now()) return memory.nodes;

  const preferred = getCachedPoolNode(env.DB, region);
  let nodes = await listPoolNodesInDb(env, info.hint, info.targetCountry, targetColos);
  if (preferred) {
    cachePoolNode(env.DB, region, preferred);
    nodes = [preferred, ...nodes.filter((node) => node.name !== preferred.name)];
  }
  if (nodes.length === 0) {
    const node = await resolvePoolNode(env, region);
    nodes = [node];
  }
  let map = poolCandidatesCache.get(env.DB);
  if (!map) {
    map = new Map();
    poolCandidatesCache.set(env.DB, map);
  }
  map.set(region, { nodes, expiresAt: Date.now() + POOL_CACHE_TTL_MS });
  return nodes;
}


// ---------------------------------------------------------------------------
// Origin-aware "auto" routing
// ---------------------------------------------------------------------------
// "auto" used to fetch directly from whichever Cloudflare edge handled the
// viewer request. That is close to the viewer, not necessarily the stream
// host. We instead race lightweight HEAD probes for the target host through
// the fixed regional relay objects, remember the fastest (and next-fastest)
// relay per host in memory + D1, and send the real request through the relay
// closest to the origin. If probing fails, we fall back to the direct edge.

interface AutoRouteEntry {
  candidates: RegionHint[];
  expiresAt: number;
}

const AUTO_ROUTE_TTL_MS = 30 * 60 * 1000;
const AUTO_PROBE_TIMEOUT_MS = 2_000;
const AUTO_PROBE_CANDIDATES: RegionHint[] = [...REGION_HINTS];
const AUTO_ROUTE_KEY_PREFIX = "auto:route:v1:";

const autoRouteMemory = new Map<D1Database, Map<string, AutoRouteEntry>>();

export function resetAutoRouteCache(): void {
  autoRouteMemory.clear();
}

function isRegionHint(value: unknown): value is RegionHint {
  return typeof value === "string" && (REGION_HINTS as readonly string[]).includes(value);
}

function autoHostKey(targetUrl: string): string | null {
  try {
    const url = new URL(targetUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.host.toLowerCase();
  } catch {
    return null;
  }
}

function parseAutoRouteValue(raw: string | null | undefined): AutoRouteEntry | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as { candidates?: unknown; expiresAt?: unknown };
    if (!value || typeof value !== "object") return null;
    if (typeof value.expiresAt !== "number" || value.expiresAt <= Date.now()) return null;
    if (!Array.isArray(value.candidates)) return null;
    const candidates = value.candidates.filter(isRegionHint);
    if (candidates.length === 0) return null;
    return { candidates: Array.from(new Set(candidates)).slice(0, 3), expiresAt: value.expiresAt };
  } catch {
    return null;
  }
}

function memoryAutoRoute(db: D1Database, host: string): AutoRouteEntry | null {
  const entry = autoRouteMemory.get(db)?.get(host);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    autoRouteMemory.get(db)?.delete(host);
    return null;
  }
  return entry;
}

function storeMemoryAutoRoute(db: D1Database, host: string, entry: AutoRouteEntry): void {
  let map = autoRouteMemory.get(db);
  if (!map) {
    map = new Map();
    autoRouteMemory.set(db, map);
  }
  map.set(host, entry);
}

async function loadAutoRouteFromDb(env: Env, host: string): Promise<AutoRouteEntry | null> {
  try {
    const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?")
      .bind(AUTO_ROUTE_KEY_PREFIX + host)
      .first<{ value: string }>();
    return parseAutoRouteValue(row?.value);
  } catch {
    return null;
  }
}

async function persistAutoRoute(env: Env, host: string, entry: AutoRouteEntry): Promise<void> {
  try {
    await env.DB.prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
      .bind(AUTO_ROUTE_KEY_PREFIX + host, JSON.stringify(entry))
      .run();
  } catch {
    /* route cache persistence is best effort */
  }
}

interface AutoProbeResult {
  hint: RegionHint;
  latencyMs: number;
  status: number;
}

async function probeAutoCandidate(
  env: Env,
  hint: RegionHint,
  probeUrl: string,
  headers: Record<string, string> | undefined,
): Promise<AutoProbeResult | null> {
  const startedAt = Date.now();
  try {
    const result = await fetchViaNode(
      env,
      `${FIXED_NODE_PREFIX}${hint}`,
      hint,
      "auto",
      {
        url: probeUrl,
        method: "HEAD",
        headers,
        timeoutMs: AUTO_PROBE_TIMEOUT_MS,
      },
      null,
    );
    const status = result.meta.status;
    await result.response.body?.cancel().catch(() => undefined);
    if (status >= 500) return null;
    return { hint, latencyMs: Date.now() - startedAt, status };
  } catch {
    return null;
  }
}

async function probeAutoRoute(
  env: Env,
  targetUrl: string,
  headers: Record<string, string> | undefined,
): Promise<AutoRouteEntry | null> {
  let probeUrl: string;
  try {
    probeUrl = `${new URL(targetUrl).origin}/`;
  } catch {
    return null;
  }
  const settled = await Promise.all(
    AUTO_PROBE_CANDIDATES.map((hint) => probeAutoCandidate(env, hint, probeUrl, headers)),
  );
  const reachable = settled.filter((item): item is AutoProbeResult => item !== null);
  if (reachable.length === 0) return null;
  reachable.sort((a, b) => a.latencyMs - b.latencyMs || (a.status < 500 ? -1 : 1));
  return {
    candidates: reachable.slice(0, 3).map((item) => item.hint),
    expiresAt: Date.now() + AUTO_ROUTE_TTL_MS,
  };
}

async function resolveAutoRoute(env: Env, targetUrl: string, headers?: Record<string, string>): Promise<AutoRouteEntry | null> {
  const host = autoHostKey(targetUrl);
  if (!host) return null;

  const cached = memoryAutoRoute(env.DB, host);
  if (cached) return cached;
  const fromDb = await loadAutoRouteFromDb(env, host);
  if (fromDb) {
    storeMemoryAutoRoute(env.DB, host, fromDb);
    return fromDb;
  }

  // Do not coalesce probes across requests: a shared promise would be tied to
  // whichever request started it and can never settle for later requests once
  // that request ends. Duplicate probes only happen on a cold host cache.
  const route = await probeAutoRoute(env, targetUrl, headers);
  if (route) {
    storeMemoryAutoRoute(env.DB, host, route);
    await persistAutoRoute(env, host, route);
  }
  return route;
}

async function fetchViaAuto(env: Env, init: EgressRequest): Promise<EgressResult> {
  const route = await resolveAutoRoute(env, init.url, init.headers);
  if (!route || route.candidates.length === 0) {
    return await fetchDirect("auto", init);
  }

  const baseTimeoutMs = Math.min(Math.max(Number(init.timeoutMs) || UPSTREAM_CONNECT_TIMEOUT_MS, 1_000), 60_000);
  // Bound the whole failover sequence: a dead origin that stalls every relay
  // must not multiply the connect timeout by the candidate count.
  const budgetMs = baseTimeoutMs + 3_000;
  const startedAt = Date.now();
  let lastResult: EgressResult | null = null;
  let lastError: unknown = null;
  for (let index = 0; index < route.candidates.length; index++) {
    const hint = route.candidates[index]!;
    const remaining = budgetMs - (Date.now() - startedAt);
    if (remaining < 1_000) break;
    const attemptInit: EgressRequest = { ...init, timeoutMs: Math.min(baseTimeoutMs, remaining) };
    try {
      const result = await fetchViaNode(env, `${FIXED_NODE_PREFIX}${hint}`, hint, "auto", attemptInit);
      if (isOkStatus(result.meta.status) && result.meta.status !== 204) return result;
      // Geo-blocked relays can answer 403/404/429 as well as 5xx. Remember the
      // response and try the next candidate rather than surfacing it.
      await result.response.body?.cancel().catch(() => undefined);
      lastResult = result;
    } catch (error) {
      /* transport failure: try the next candidate while budget remains */
      lastError = error;
    }
  }
  if (lastResult) return lastResult;
  if (lastError) {
    // Relays all errored quickly (e.g. a relay node problem): try the direct
    // edge if meaningful time is left in the budget.
    const remaining = budgetMs - (Date.now() - startedAt);
    if (remaining > 1_000) {
      try {
        return await fetchDirect("auto", { ...init, timeoutMs: Math.min(baseTimeoutMs, remaining) });
      } catch {
        /* fall through to the relay error */
      }
    }
    throw lastError instanceof Error ? lastError : new EgressTransportError("Auto relay failed");
  }
  return await fetchDirect("auto", init);
}

/** Send one request through the relay selected for `region` (or nearest for auto). */
export async function fetchViaRegion(env: Env, region: RegionId, init: EgressRequest): Promise<EgressResult> {
  if (region === "auto") return await fetchViaAuto(env, init);
  const info = getRegion(region);
  if (!info.hint) return fetchDirect(region, init);

  if (info.targetCountry) {
    const candidates = await resolvePoolCandidates(env, region);
    const baseTimeoutMs = Math.min(Math.max(Number(init.timeoutMs) || UPSTREAM_CONNECT_TIMEOUT_MS, 1_000), 60_000);
    const budgetMs = baseTimeoutMs + 2_000;
    const startedAt = Date.now();
    let lastResult: EgressResult | null = null;
    let lastError: unknown = null;
    for (let index = 0; index < candidates.length; index++) {
      const node = candidates[index]!;
      const remaining = budgetMs - (Date.now() - startedAt);
      if (remaining < 1_000) break;
      const attemptInit: EgressRequest = { ...init, timeoutMs: Math.min(baseTimeoutMs, remaining) };
      try {
        const result = await fetchViaNode(env, node.name, info.hint, region, attemptInit, node.colo);
        if (result.meta.status >= 500 && index < candidates.length - 1) {
          await result.response.body?.cancel().catch(() => undefined);
          lastResult = result;
          continue;
        }
        return result;
      } catch (error) {
        lastError = error;
        // A pinned pool node can become unreachable; the next verified node in
        // the same country is a drop-in replacement while time remains.
      }
    }
    if (lastResult) return lastResult;
    throw lastError instanceof Error ? lastError : new EgressTransportError(`${info.code} relay failed`);
  }

  return await fetchViaNode(env, `${FIXED_NODE_PREFIX}${info.hint}`, info.hint, region, init);
}

// ---------------------------------------------------------------------------
// Egress Lab probe
// ---------------------------------------------------------------------------

export interface ProbeResult {
  region: RegionId;
  colo: string;
  country: string;
  latencyMs: number;
  hint: string | null;
  bestEffort: boolean;
  node: string;
  poolSize?: number;
}

export async function probeRegion(env: Env, region: RegionId): Promise<ProbeResult> {
  const info = getRegion(region);

  if (!info.hint) {
    const target = `${DEFAULT_PROBE_URL}`;
    const traceUrl = buildTraceUrl(env, region, "edge");
    const result = await fetchDirect(region, {
      url: traceUrl || target,
      method: "GET",
      timeoutMs: 12_000,
      headers: TRACE_HEADERS,
    });
    if (!isOkStatus(result.meta.status)) {
      await result.response.body?.cancel().catch(() => undefined);
      throw new EgressTransportError(`Probe endpoint returned HTTP ${result.meta.status}`);
    }
    const { colo, country } = parseTrace(await result.response.text());
    if (!colo) throw new EgressTransportError("Probe endpoint did not report a Cloudflare colo");
    return {
      region,
      colo,
      country,
      latencyMs: result.meta.durationMs,
      hint: null,
      bestEffort: false,
      node: "edge",
    };
  }

  if (info.targetCountry) {
    const node = await resolvePoolNode(env, region);
    const probe = await probeViaNode(env, node.name, info.hint, region);
    const count = await env.DB.prepare("SELECT COUNT(*) AS count FROM egress_nodes WHERE hint = ?")
      .bind(info.hint)
      .first<{ count: number }>();
    return {
      region,
      colo: probe.colo,
      country: info.targetCountry,
      latencyMs: probe.latencyMs,
      hint: info.hint,
      bestEffort: info.bestEffort,
      node: node.name,
      poolSize: Number(count?.count ?? 0),
    };
  }

  const nodeName = `${FIXED_NODE_PREFIX}${info.hint}`;
  const probe = await probeViaNode(env, nodeName, info.hint, region);
  return {
    region,
    colo: probe.colo,
    country: probe.country,
    latencyMs: probe.latencyMs,
    hint: info.hint,
    bestEffort: info.bestEffort,
    node: probe.node,
  };
}
