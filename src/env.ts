import type { Egress } from "./egress";

export interface Env {
  DB: D1Database;
  EGRESS: DurableObjectNamespace<Egress>;
  ASSETS: Fetcher;

  /**
   * Required. Dashboard login password. Set with `wrangler secret put ADMIN_PASSWORD`.
   * When unset, the app fails closed and the login page explains how to configure it.
   */
  ADMIN_PASSWORD?: string;
  /** Optional stable secret for signing dashboard session cookies. */
  SESSION_SECRET?: string;
  /** Optional fixed HMAC secret for stream URLs. Generated and stored in D1 when unset. */
  SIGNING_SECRET?: string;
  /** Set to "true" ONLY for local development against a LAN / localhost upstream. */
  ALLOW_PRIVATE_HOSTS?: string;
  /** Override for the trace endpoint used by the Egress Lab. */
  PROBE_URL?: string;
  /**
   * Optional FlareSolverr-style browser solver base URL used by the DaddyLive
   * plugin to solve Cloudflare Turnstile challenges (e.g. http://solver:8191).
   * Without it the plugin keeps its non-solver fallback behavior.
   */
  DADDYLIVE_SOLVER_URL?: string;
  /** Optional bearer token sent to the DaddyLive solver service. */
  DADDYLIVE_SOLVER_TOKEN?: string;
  /** Alias for DADDYLIVE_SOLVER_URL. */
  FLARESOLVERR_URL?: string;
  /** Alias for DADDYLIVE_SOLVER_TOKEN. */
  FLARESOLVERR_TOKEN?: string;
}

export const DEFAULT_USER_AGENT = "VLC/3.0.20 LibVLC/3.0.20";
export const MAX_PLAYLIST_BYTES = 5 * 1024 * 1024;
export const MAX_MANIFEST_BYTES = 5 * 1024 * 1024;
export const MAX_CHANNELS = 20_000;
export const CHANNEL_PAGE_LIMIT = 120;
export const MAX_CHANNEL_PAGE_LIMIT = 200;
export const UPSTREAM_CONNECT_TIMEOUT_MS = 15_000;
export const PLAYLIST_FETCH_TIMEOUT_MS = 25_000;
export const SESSION_TTL_SECONDS = 7 * 24 * 60 * 60;
export const MAX_POOL_NODES = 32;
