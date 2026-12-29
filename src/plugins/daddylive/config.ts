import { DEFAULT_SERVER, isPlayerServer, type PlayerServer } from "./servers";

export const DADDYLIVE_PLUGIN_ID = "daddylive";
export const DEFAULT_BASE_URL = "https://thedaddy.li";

export const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export function htmlHeaders(referer: string): Record<string, string> {
  return {
    "user-agent": USER_AGENT,
    referer,
    accept: "text/html,application/xhtml+xml",
    "accept-encoding": "identity",
  };
}

export interface DaddyliveConfig {
  baseUrl: string;
  server: PlayerServer;
}

export function resolvePluginConfig(options: Record<string, string>): DaddyliveConfig {
  const rawBase = (options.baseUrl || DEFAULT_BASE_URL).trim();
  let baseUrl = DEFAULT_BASE_URL;
  try {
    const parsed = new URL(rawBase);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      baseUrl = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
    }
  } catch {
    baseUrl = DEFAULT_BASE_URL;
  }
  const server = isPlayerServer(options.server) ? options.server : DEFAULT_SERVER;
  return { baseUrl, server };
}
