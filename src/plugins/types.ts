import type { ChannelContextRow } from "../db";
import type { EgressAttempt, EgressRequest, EgressResult } from "../egress";
import type { Env } from "../env";
import type { RegionId } from "../regions";
import type { ChannelRouting, StreamKind } from "../stream";

// ---------------------------------------------------------------------------
// Plugin metadata and configuration
// ---------------------------------------------------------------------------

export interface PluginOptionField {
  key: string;
  label: string;
  type: "text" | "url" | "select";
  placeholder?: string;
  description?: string;
  required?: boolean;
  default?: string;
  choices?: Array<{ value: string; label: string }>;
}

export interface PluginMeta {
  id: string;
  name: string;
  version: string;
  description: string;
  homepage?: string;
  options: PluginOptionField[];
}

export interface PluginSummary {
  id: string;
  name: string;
  version: string;
  description: string;
  homepage?: string;
  /** True when the plugin can provide channels for a playlist. */
  providesChannels: boolean;
  /** True when the plugin can relay its own plugin:// streams. */
  handlesStreams: boolean;
  options: PluginOptionField[];
}

// ---------------------------------------------------------------------------
// Channel providers (plugin-backed playlists)
// ---------------------------------------------------------------------------

export interface PluginChannel {
  /** Stable identity inside the plugin; keeps channel ids and enabled state across refreshes. */
  key: string;
  name: string;
  groupTitle?: string;
  tvgId?: string | null;
  tvgName?: string | null;
  tvgLogo?: string | null;
  /** Stream locator (`plugin://<pluginId>/...`) or a regular http(s) URL. */
  url: string;
}

export interface PluginFetchInit {
  method?: "GET" | "HEAD";
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export interface PluginFetchResponse {
  status: number;
  /** Final URL after redirects. */
  url: string;
  headers: Headers;
  bytes: Uint8Array;
  text(): string;
}

export interface PluginFetchResult {
  response: PluginFetchResponse;
  region: RegionId;
  colo: string;
  durationMs: number;
  attempts: EgressAttempt[];
}

export interface PluginListContext {
  env: Env;
  /** Egress regions to try in order (playlist region followed by fallbacks). */
  regions: RegionId[];
  allowPrivate: boolean;
  /** Validated playlist-level plugin options. */
  options: Record<string, string>;
  /**
   * Fetch a URL through the region chain. Tries regions in order until a 2xx
   * response; throws when the URL is disallowed or every region fails.
   */
  fetch(url: string, init?: PluginFetchInit): Promise<PluginFetchResult>;
}

export interface PluginListResult {
  channels: PluginChannel[];
  skipped?: number;
  egress?: {
    region: RegionId;
    colo: string;
    durationMs: number;
    attempts: EgressAttempt[];
  };
}

// ---------------------------------------------------------------------------
// Stream handlers
// ---------------------------------------------------------------------------

export interface PluginLocator {
  pluginId: string;
  /** Path after `plugin://<id>/`, e.g. "channel/44". */
  path: string;
  segments: string[];
  params: URLSearchParams;
  raw: string;
}

export interface PluginStreamContext {
  env: Env;
  /** Incoming player request (either /s/ primary or a signed /r/ child). */
  request: Request;
  url: URL;
  method: "GET" | "HEAD";
  channel: ChannelContextRow;
  locator: PluginLocator;
  pluginOptions: Record<string, string>;
  routing: ChannelRouting;
  /** Regions to try in order for upstream fetches (requested region first). */
  regions: RegionId[];
  /** Primary region for this request (regions[0]). */
  region: RegionId;
  /** `stream` for /s/ requests, `resource` for verified signed /r/ requests. */
  kind: "stream" | "resource";
  /** Verified upstream URL for /r/ child requests; null for /s/ requests. */
  resource: { targetUrl: string; region: RegionId } | null;
  allowPrivate: boolean;
  origin: string;
  feedKey: string;
  playlistId: string;
  channelId: string;
  /** Mint a signed /r/ URL bound to this playlist, channel, region and target. */
  signResourceUrl(targetUrl: string, region: RegionId): Promise<string>;
  /** Low-level egress fetch through one region (no failover). */
  fetchViaRegion(region: RegionId, init: EgressRequest): Promise<EgressResult>;
  /** Fetch through `regions` until a 2xx response, buffering the body. */
  fetch(url: string, init?: PluginFetchInit, regions?: RegionId[]): Promise<PluginFetchResult>;
}

export interface PluginStreamHandler {
  /** Handle a primary stream request or a signed child resource request. */
  handle(ctx: PluginStreamContext): Promise<Response>;
}

export interface VantagePlugin {
  meta: PluginMeta;
  /** Provide the channel list for playlists created from this plugin. */
  listChannels?(ctx: PluginListContext): Promise<PluginListResult>;
  /** Relay streams for channels whose source URL is `plugin://<id>/...`. */
  stream?: PluginStreamHandler;
}

/** Optional hint a plugin can attach via response headers for probes. */
export type PluginStreamKind = StreamKind;
